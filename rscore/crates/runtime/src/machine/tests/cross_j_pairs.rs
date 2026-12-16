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
    apply_runtime_live(
        runtime,
        RuntimeLiveInput {
            runtime_txs: Vec::new(),
            entity_inputs: inputs
                .iter()
                .cloned()
                .map(|input| RuntimeEntityInput::decode(input).expect("input"))
                .collect(),
            timestamp: 10_000,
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
        vec![target.clone(), source.clone(), source.clone()],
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
