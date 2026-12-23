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
    for inputs in [
        vec![target.clone()],
        vec![without_marker(&source)],
        vec![target.clone(), later],
        vec![target.clone(), unknown],
        vec![target.clone(), crowded],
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
    let mut funding = run(runtime_from_initial(&fixture, "user").unwrap(), &payments);
    let initial = relay_openings(&mut funding, &hub());
    let mut funded = run(hub(), &initial);
    let acks = relay_openings(&mut funded, &funding.replica);
    let credited = run(funding.replica, &acks);
    let open = || apply_fixture_frame(run(hub(), &initial).replica, &fixture["frames"][0]).unwrap();
    let mut opened = open();
    let pair = relay_openings(&mut opened, &credited.replica);
    let mut answered = run(credited.replica, &pair);
    let answers = relay_openings(&mut answered, &opened.replica);
    assert_eq!(answers.len(), 2);
    let credit = json!({"entityId": at_user[1]["entityId"], "signerId": at_user[1]["signerId"],
        "entityTxs": [{"type": "extendCredit", "data": {
            "counterpartyEntityId": at_hub[1]["entityId"], "tokenId": 1,
            "amount": {"__xlnType": "BigInt", "value": "1000001"}}}]});
    let mut next = run(answered.replica, &[credit]);
    let successor = relay_openings(&mut next, &opened.replica);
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
    let mut answered = run(user, &opening);
    let answers = relay_openings(&mut answered, &opened_hub);
    assert_eq!(answers.len(), 2);
    let credit = json!({"entityId": at_user[1]["entityId"], "signerId": at_user[1]["signerId"],
        "entityTxs": [{"type": "extendCredit", "data": {
            "counterpartyEntityId": at_hub[1]["entityId"], "tokenId": 1,
            "amount": {"__xlnType": "BigInt", "value": "1000001"}}}]});
    let mut next = run(answered.replica, &[credit]);
    let mut successor = relay_openings(&mut next, &opened_hub);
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

/// Use real signed Account inputs. A recovered source is the same exact
/// proposal the durable projection emits beside a retried target.
fn relay_openings(sent: &mut RuntimeApplyResult, recipient: &RuntimeReplica) -> Vec<Value> {
    let mut rows = Vec::new();
    for entity in &sent.outputs.entities {
        let key = RuntimeEntityKey::new(entity.entity_id, &entity.signer_id).unwrap();
        for output in &entity.local_entity_outputs {
            let sibling = sent
                .replica
                .retained_source(&key, output)
                .expect("retained source");
            for (origin, output) in std::iter::once((key.clone(), output.clone())).chain(sibling) {
                let sender = format!("0x{}", hex::encode(origin.entity_id));
                for mut row in crate::processor::encode_local_entity_outputs(
                    vec![output],
                    &sender,
                    &origin.signer_id,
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
                        .find(|target| {
                            row["entityId"] == format!("0x{}", hex::encode(target.entity_id))
                        })
                        .unwrap();
                    row["signerId"] = json!(destination.signer_id);
                    rows.push(row);
                }
            }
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

/// TS: 'a pair opens for one day after its creation and is refused after it'. An old signed opening would let the Hub open
/// the order at a price the user gave long ago. Once open, the order rests for as long as the user wants.
#[test]
fn a_pair_opens_for_one_day_and_is_refused_after_it() {
    let fixture = credit_fixture();
    // Commit height one on both Accounts before the Hub proposes the locks.
    // A refusal needs that committed state to sign again.
    let payments = [0, 1].map(|i| {
        payment(
            &fixture["frames"][1]["canonicalEntityInputs"][i],
            &fixture["frames"][2]["canonicalEntityInputs"][i],
            1,
        )
    });
    let user = || run(runtime_from_initial(&fixture, "user").unwrap(), &payments);
    for late in [0, 1] {
        let mut funding = user();
        let hub = runtime_from_initial(&fixture, "hub").unwrap();
        let initial = relay_openings(&mut funding, &hub);
        let mut funded = run(hub, &initial);
        assert_eq!(funded.account_commits.len(), 2);
        let acks = relay_openings(&mut funded, &funding.replica);
        assert_eq!(acks.len(), 2, "funding ACKs: {acks:?}");
        let credited = run(funding.replica, &acks);
        assert_eq!(credited.account_commits.len(), 2);
        let mut opened = apply_fixture_frame(funded.replica, &fixture["frames"][0]).unwrap();
        let pair = relay_openings(&mut opened, &credited.replica);
        assert_eq!(pair.len(), 2, "opening proposals: {pair:?}");
        let lock = &pair[0]["entityTxs"][0]["data"]["proposal"]["frame"]["accountTxs"][0]["data"];
        let created_at = lock["route"]["createdAt"].as_u64().expect("createdAt");
        let now = created_at + 24 * 60 * 60 * 1_000 - 1 + late;
        let mut answered = run_at(credited.replica, &pair, now);
        assert_replay_matches_live(run(user().replica, &acks).replica, &answered).expect("replay");
        let answers = relay_openings(&mut answered, &opened.replica);
        assert_eq!(answers.len(), 2);
        let mut hub = run_at(opened.replica, &answers, now);
        if late == 0 {
            assert_eq!(answered.account_commits.len(), 2);
            assert_eq!(hub.account_commits.len(), 2);
            continue;
        }
        assert!(answered.account_commits.is_empty());
        assert!(answered.outputs.refused_source_context.is_none());
        for answer in &answers {
            assert_eq!(answer["entityTxs"][0]["data"]["kind"], "dispute");
            assert!(
                answer.get(MARKER).is_none(),
                "a refusal is no half of a pair"
            );
        }
        // A lock stranded in either Account queue would also be silent.
        assert_opening_drained(&mut answered.replica, &pair);
        assert_opening_drained(&mut hub.replica, &answers);
        assert!(hub.account_commits.is_empty());
        assert!(relay_openings(&mut hub, &answered.replica).is_empty());
        let mut next = run_at(hub.replica, &[], now + 60_000);
        assert!(relay_openings(&mut next, &answered.replica).is_empty());
    }
}

#[test]
fn credit_refused_target_replays_both_inputs_then_accepts_two_partial_repayments() {
    target_repayment_case(
        &credit_fixture(),
        |result, _| result.replica,
        |result, _| result.replica,
    );
}

pub(crate) fn credit_fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}

/// Each side can resume from its own journal at the refusal boundary.
/// Independent counterexamples and the in-memory replay stay outside those journals.
pub(crate) fn target_repayment_case(
    fixture: &Value,
    mut user_step: impl FnMut(RuntimeApplyResult, bool) -> RuntimeReplica,
    mut hub_step: impl FnMut(RuntimeApplyResult, bool) -> RuntimeReplica,
) {
    let target = &fixture["frames"][1]["canonicalEntityInputs"][0];
    let hub_target = &fixture["frames"][2]["canonicalEntityInputs"][0];
    let policy = json!({"entityId":target["entityId"],"signerId":target["signerId"],
    "entityTxs":[{"type":"setAccountCreditPolicy","data":{
        "counterpartyEntityId":hub_target["entityId"],"usdCreditLimitMinor":null,
        "tokenHardLimits":{"1":{"__xlnType":"BigInt","value":"900"}}
    }}]});
    let user = || {
        run(
            runtime_from_initial(fixture, "user").unwrap(),
            std::slice::from_ref(&policy),
        )
    };
    let mut hub = run(
        runtime_from_initial(fixture, "hub").unwrap(),
        &[payment(hub_target, target, 900)],
    );
    let before = user_step(user(), false);
    let initial = relay_openings(&mut hub, &before);
    let mut credited = run(before, &initial);
    let replay = run(user().replica, &initial).replica;
    let ack = relay_openings(&mut credited, &hub.replica);
    let funded = run(hub_step(hub, false), &ack);
    assert_eq!(funded.account_commits.len(), 1);
    let mut opened = apply_fixture_frame(hub_step(funded, false), &fixture["frames"][0]).unwrap();
    let pair = relay_openings(&mut opened, &credited.replica);
    assert_eq!(pair.len(), 2);
    let roots = entity_roots(&credited.replica);
    let mut refused = run(user_step(credited, false), &pair);
    assert!(refused.account_commits.is_empty());
    assert!(refused.outputs.refused_source_context.is_some());
    assert_eq!(refused.outputs.entities.len(), 1);
    assert_eq!(
        refused.applied_frame.as_ref().unwrap().entity_inputs.len(),
        2
    );
    let mut replay = assert_replay_matches_live(replay, &refused).unwrap();
    let signed_source = pair
        .iter()
        .find(|row| {
            row["entityTxs"][0]["data"]["proposal"]["frame"]["accountTxs"][0]["data"]["leg"]
                == "source"
        })
        .expect("source");
    let mut hub = hub_step(opened, false);
    for height in [2, 3] {
        let rejection = relay_openings(&mut refused, &hub);
        assert_eq!(rejection.len(), 1);
        assert_eq!(rejection[0]["entityTxs"][0]["data"]["kind"], "dispute");
        // Try the signed payment before the refusal. LEFT still owns the
        // opening, so no account can make progress on that input alone.
        let mut pay = run(
            user_step(refused, true),
            &[payment(target, hub_target, 450)],
        );
        replay = assert_replay_matches_live(replay, &pay).unwrap();
        let repayment = relay_openings(&mut pay, &hub);
        assert_eq!(repayment.len(), 1);
        let premature = run(hub, &repayment);
        assert!(premature.account_commits.is_empty());
        let holding = run(hub_step(premature, false), &rejection);
        assert!(holding.account_commits.is_empty());
        let mut holding = hub_step(holding, true);
        if height == 2 {
            for overpay in [false, true] {
                let mut request = payment(target, hub_target, if overpay { 901 } else { 1 });
                if !overpay {
                    request["entityTxs"]
                        .as_array_mut()
                        .unwrap()
                        .push(payment(target, hub_target, 899)["entityTxs"][0].clone());
                }
                let mut other = run(
                    run(run(user().replica, &initial).replica, &pair).replica,
                    &[request],
                );
                let messages = relay_openings(&mut other, &holding);
                assert_eq!(messages.len(), 1);
                assert_eq!(
                    messages[0]["entityTxs"][0]["data"]["proposal"]["frame"]["accountTxs"]
                        .as_array()
                        .unwrap()
                        .len(),
                    if overpay { 1 } else { 2 }
                );
                let unchanged = run(holding, &messages);
                assert!(unchanged.account_commits.is_empty());
                holding = hub_step(unchanged, false);
            }
        }
        let mut retry = run(holding, &repayment);
        assert_eq!(retry.account_commits.len(), 1);
        assert_eq!(retry.account_commits[0].frame_height, height);
        let resend = relay_openings(&mut retry, &pay.replica);
        assert_eq!(resend.len(), 2);
        assert!(resend.contains(signed_source));
        refused = run(user_step(pay, false), &resend);
        replay = assert_replay_matches_live(replay, &refused).unwrap();
        assert!(
            refused
                .account_commits
                .iter()
                .any(|commit| commit.state_hash == retry.account_commits[0].state_hash)
        );
        hub = hub_step(retry, false);
        if height == 2 {
            assert_eq!(refused.account_commits.len(), 1);
            assert!(refused.outputs.refused_source_context.is_some());
            assert_eq!(entity_roots(&refused.replica)[0], roots[0]);
        }
    }
    assert!(refused.outputs.refused_source_context.is_none());
    assert_eq!(refused.account_commits.len(), 3);
    let acks = relay_openings(&mut refused, &hub);
    assert_eq!(acks.len(), 2);
    let final_hub = run(hub, &acks);
    assert_eq!(final_hub.account_commits.len(), 2);
    user_step(refused, false);
    hub_step(final_hub, false);
}
