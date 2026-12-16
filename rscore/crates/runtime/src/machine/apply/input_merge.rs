use std::collections::BTreeMap;

use serde_json::Value;
use xln_rscore_engine::AccountTx;
use xln_rscore_protocol::CanonicalValue;

use super::{AccountInputKind, EntityPendingWork, RuntimeEntityInput};

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Origin<'a> {
    Continuation,
    Transactions {
        source_runtime: Option<&'a str>,
        source_pull: bool,
    },
}

pub(in crate::machine) fn has_source_pull(input: &RuntimeEntityInput) -> bool {
    input.pending_work().iter().any(|work| {
        let EntityPendingWork::Account { row, .. } = work else {
            return false;
        };
        let AccountInputKind::AckFrame { frame, .. } = &row.input.kind else {
            return false;
        };
        frame.frame.txs.iter().any(|tx| {
            let AccountTx::CrossPullLock { data } = tx else {
                return false;
            };
            let leg = data
                .field("crossJurisdiction")
                .and_then(|route| route.field("leg"));
            matches!(leg, Some(CanonicalValue::String(side)) if side == "source")
        })
    })
}

/// TS `countMeaningfulEntityInputs`, for the fields that this engine admits:
/// anything but a bare wake.
pub(super) fn is_meaningful_entity_input(input: &Value) -> bool {
    ["entityTxs", "jPrefixAttestations"].iter().any(|field| {
        match input
            .get(field)
            .map(|rows| rows.get("value").unwrap_or(rows))
        {
            Some(Value::Array(rows)) => !rows.is_empty(),
            Some(Value::Object(rows)) => !rows.is_empty(),
            _ => false,
        }
    })
}

pub(super) fn is_local_tx_lane(input: &RuntimeEntityInput) -> bool {
    input.has_entity_txs()
        && input.source_runtime_id().is_none()
        && !has_source_pull(input)
        && input.runtime_output().is_none()
        && input.atomic_pair().is_none()
        && input.j_prefix_attestation().is_none()
        && !input.is_board_handover_only()
}

pub(in crate::machine) fn is_continuation_lane(input: &RuntimeEntityInput) -> bool {
    !input.has_entity_txs()
        && !has_source_pull(input)
        && input.runtime_output().is_none()
        && input.atomic_pair().is_none()
        && input.j_prefix_attestation().is_none()
        && !input.is_board_handover_only()
}

/// TS mergeEntityInputs iterates lanes in insertion order. A later input
/// from A in [A, B, A] contributes to the first lane before B, even when
/// it belongs to another Account or source frame. Only Entity admission
/// uses these ranks. Selection, Runtime receipts and WAL slots stay FIFO.
pub(super) fn merge_positions(inputs: &[RuntimeEntityInput]) -> Vec<usize> {
    let mut first = BTreeMap::new();
    let mut positions = Vec::with_capacity(inputs.len());
    for (index, input) in inputs.iter().enumerate() {
        // Only a new authenticated output starts a fresh merge window.
        if input.runtime_output().is_some() {
            first.clear();
            positions.push(index);
            continue;
        }
        if let Some(pair) = input.atomic_pair() {
            // TS moves source pulls behind ready inputs, then restores
            // adjacency at the earlier (target) leg of the intact pair.
            positions.push(index);
            if index > 0
                && inputs[index - 1].atomic_pair() == Some(pair)
                && has_source_pull(&inputs[index - 1])
                && !has_source_pull(input)
            {
                positions.swap(index - 1, index);
            }
            continue;
        }
        if input.j_prefix_attestation().is_some() || input.is_board_handover_only() {
            positions.push(index);
            continue;
        }
        let source_pull = has_source_pull(input);
        let origin = if input.has_entity_txs() {
            Origin::Transactions {
                source_runtime: input.source_runtime_id(),
                source_pull,
            }
        } else {
            Origin::Continuation
        };
        let key = (input.entity_id(), input.signer_id(), origin);
        let lane = *first.entry(key).or_insert(index);
        positions.push(if source_pull {
            inputs.len() + lane
        } else {
            lane
        });
    }
    positions
}

#[cfg(test)]
#[path = "input_merge/origin_tests.rs"]
mod origin_tests;

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::{Value, json};

    pub(super) fn apply(
        replica: crate::RuntimeReplica,
        entity_inputs: Vec<RuntimeEntityInput>,
        timestamp: u64,
    ) -> crate::RuntimeApplyResult {
        crate::apply_runtime_live(
            replica,
            crate::RuntimeLiveInput {
                runtime_txs: Vec::new(),
                entity_inputs,
                timestamp,
            },
            &mut crate::CanonicalEntityInfraMaterializer::new(),
        )
        .expect("reject only the out-of-sequence remote command")
    }

    pub(super) fn replica() -> crate::RuntimeReplica {
        crate::machine::tests::replica(crate::RuntimeLimits::hlt()).expect("single owner")
    }

    pub(crate) fn signed_commands() -> impl Fn(&str, &[usize]) -> RuntimeEntityInput {
        let key = replica().e_replicas.keys().next().expect("owner").clone();
        let entity = super::super::render_word(&key.entity_id);
        let chat = |message: &str| {
            RuntimeEntityInput::decode(json!({
                "entityId": entity, "signerId": key.signer_id,
                "entityTxs": [{"type":"chat","data":{"from":key.signer_id,"message":message}}]
            }))
            .expect("local chat")
        };
        let signed = apply(
            replica(),
            vec![chat("one"), chat("two"), chat("three")],
            200,
        );
        let txs = &signed.replica.e_replicas[&key]
            .entity_consensus
            .certified_frame_head
            .as_ref()
            .expect("signed commands")
            .frame
            .txs;
        assert_eq!(txs.len(), 3);
        let commands = txs.iter().map(|tx| json!({
            "type": "entityCommand", "data": crate::tagged_json_from_canonical_value(&tx.wire_data)
                .expect("signed body")
        })).collect::<Vec<_>>();
        move |source, nonces| {
            let rows = nonces
                .iter()
                .map(|nonce| &commands[nonce - 1])
                .collect::<Vec<_>>();
            RuntimeEntityInput::decode(json!({
                "entityId": entity, "signerId":key.signer_id,
                "from": format!("0x{}", source.repeat(20)), "runtimeId": format!("0x{}", "cc".repeat(20)),
                "sourceRuntimeFrame": {"height": nonces[0],"timestamp":200},
                "entityTxs": rows,
            })).expect("remote command")
        }
    }

    #[test]
    fn rejected_remote_envelope_cannot_lend_its_nonce_to_another_origin() {
        let command = signed_commands();
        let invalid = command("aa", &[1, 3]);
        let dependent = command("bb", &[2]);
        let healthy = command("dd", &[1]);
        let expected = apply(replica(), vec![healthy.clone()], 201);
        let result = apply(replica(), vec![invalid, dependent, healthy.clone()], 201);
        let receipt = result.applied_input.expect("accepted receipt");
        assert_eq!(receipt.entity_inputs, 1);
        assert_eq!(receipt.canonical_wire_bytes, healthy.canonical_wire_bytes());
        assert_eq!(
            result.applied_frame.expect("accepted WAL").entity_inputs,
            [healthy.canonical().clone()]
        );
        assert_eq!(
            result.outputs.entities[0].entity_frame_hash,
            expected.outputs.entities[0].entity_frame_hash
        );
        assert!(result.replica.mempool.is_empty());
    }

    #[test]
    fn valid_remote_envelope_cannot_authorize_a_sibling_nonce() {
        let command = signed_commands();
        let first = command("aa", &[1]);
        let sibling = command("bb", &[2]);
        let result = apply(replica(), vec![first.clone(), sibling], 201);
        assert_eq!(
            result.applied_frame.expect("first WAL").entity_inputs,
            [first.canonical().clone()]
        );
        assert_eq!(result.applied_input.expect("receipt").entity_inputs, 1);
    }

    #[test]
    fn remote_command_preflight_obeys_the_selected_runtime_prefix() {
        let mut limited = replica();
        limited.limits.max_entity_inputs_per_frame = 1;
        let command = signed_commands();
        // The prefix is already in the FIFO. The next selection sees
        // committed A1 before consuming deferred A2.
        let first = command("aa", &[1]);
        let deferred = command("aa", &[2]);
        let rejected = command("bb", &[3]);
        let rejected_only = apply(replica(), vec![rejected.clone()], 201);
        assert!(rejected_only.applied_frame.is_none());
        assert!(rejected_only.applied_input.is_none());
        assert_eq!(rejected_only.replica.state.height, 0);
        let mut accepted =
            crate::machine::tests::frame_for_test(201, vec![first.clone(), deferred.clone()]);
        crate::enqueue_runtime_input(&mut limited.mempool, &mut accepted, limited.limits)
            .expect("already accepted FIFO prefix");
        let result = apply(limited, vec![rejected], 201);
        assert_eq!(
            result.applied_frame.expect("first WAL").entity_inputs,
            [first.canonical().clone()]
        );
        let receipt = result.applied_input.expect("receipt");
        assert_eq!(receipt.entity_inputs, 1);
        assert_eq!(receipt.canonical_wire_bytes, first.canonical_wire_bytes());
        assert_eq!(result.replica.mempool.entity_input_count(), 1);
        let next = apply(result.replica, Vec::new(), 202);
        assert_eq!(
            next.applied_frame.expect("second WAL").entity_inputs,
            [deferred.canonical().clone()]
        );
        assert!(next.replica.mempool.is_empty());
    }

    pub(super) fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../../../fixtures/cross-j-opening/lifecycle-v1.json"
        ))
        .expect("signed cross-J fixture")
    }

    pub(super) fn unpaired(input: &Value) -> Value {
        let mut wire = input.clone();
        wire.as_object_mut()
            .expect("Entity input")
            .remove("atomicCrossJurisdictionPair");
        wire
    }

    #[test]
    fn source_pull_proposals_use_a_separate_causal_lane() {
        let frames = fixture();
        let pair = &frames["frames"][1]["canonicalEntityInputs"];
        let mut source = unpaired(&pair[1]);
        let target = unpaired(&pair[0]);
        for key in ["from", "runtimeId", "sourceRuntimeFrame"] {
            source.as_object_mut().expect("local delivery").remove(key);
        }
        let mut ordinary = source.clone();
        ordinary["entityTxs"] = json!([{"type":"chat","data":{
            "from":source["signerId"],"message":"separate ordinary lane"
        }}]);
        let source = RuntimeEntityInput::decode(source).expect("source proposal");
        let target = RuntimeEntityInput::decode(target).expect("target proposal");
        let ordinary = RuntimeEntityInput::decode(ordinary).expect("ordinary input");
        assert!(has_source_pull(&source));
        assert!(!has_source_pull(&target));
        let positions = merge_positions(&[source.clone(), ordinary, source]);
        assert_eq!(positions[0], positions[2]);
        assert!(
            positions[1] < positions[0],
            "ready inputs precede source consumers"
        );
    }

    #[test]
    fn only_a_new_runtime_output_divides_all_ordinary_lanes() {
        let fixture = fixture();
        let frames = &fixture["frames"];
        let mut output = unpaired(&frames[2]["canonicalEntityInputs"][0]);
        output["entityTxs"] = json!([frames[0]["entityFrames"][2]["txs"][0]]);
        let output = RuntimeEntityInput::decode(output).expect("authenticated effect");
        let ack = unpaired(&frames[2]["canonicalEntityInputs"][1]);
        let mut other = ack.clone();
        other["from"] = frames[1]["canonicalEntityInputs"][0]["from"].clone();
        let mut local = ack.clone();
        for key in ["from", "runtimeId", "sourceRuntimeFrame"] {
            local.as_object_mut().expect("local input").remove(key);
        }
        let mut continuation = local.clone();
        continuation["entityTxs"] = json!([]);
        let a = RuntimeEntityInput::decode(ack).expect("first authenticated origin");
        let b = RuntimeEntityInput::decode(other).expect("second authenticated origin");
        let local = RuntimeEntityInput::decode(local).expect("local lane");
        let empty = RuntimeEntityInput::decode(continuation).expect("resident continuation");
        let inputs = super::super::merge_runtime_output_inputs(vec![
            a.clone(),
            b.clone(),
            a.clone(),
            empty.clone(),
            local.clone(),
            empty,
            output.clone(),
            a.clone(),
            b,
            output,
            local,
            a,
        ])
        .expect("idempotent effect");
        assert_eq!(merge_positions(&inputs), [0, 1, 0, 3, 4, 3, 6, 7, 8, 9, 7]);
    }
}
