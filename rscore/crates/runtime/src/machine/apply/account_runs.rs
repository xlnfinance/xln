use super::{EntityPendingWork, PendingEntityInputAdmission};

fn account_only(input: &PendingEntityInputAdmission) -> bool {
    !input.j_prefix_attested
        && !input.pending.is_empty()
        && input
            .pending
            .iter()
            .all(|work| matches!(work, EntityPendingWork::Account { .. }))
}

/// The first Account row puts materialization in commit phase. More Account
/// rows cannot create proposer work before that phase ends. After origin
/// ordering, append each contiguous run once, keeping every wire digest and
/// leaving the original Runtime inputs and their receipts untouched.
pub(super) fn batch(
    admissions: Vec<PendingEntityInputAdmission>,
) -> impl Iterator<Item = PendingEntityInputAdmission> {
    let mut inputs = admissions.into_iter().peekable();
    std::iter::from_fn(move || {
        let mut run = inputs.next()?;
        if account_only(&run) {
            while let Some(next) = inputs.next_if(|next| next.key == run.key && account_only(next))
            {
                run.pending.extend(next.pending);
            }
        }
        Some(run)
    })
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use serde_json::{Value, json};

    use super::super::{
        RuntimeEntityInput, RuntimeEntityKey, account_input_wire_digest, append_entity_pending_work,
    };
    use super::*;

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../../../fixtures/cross-j-opening/lifecycle-v1.json"
        ))
        .expect("cross-J signed fixture")
    }

    fn ack(fixture: &Value, index: usize) -> Value {
        let mut wire = fixture["frames"][2]["canonicalEntityInputs"][index].clone();
        wire.as_object_mut()
            .expect("ACK envelope")
            .remove("atomicCrossJurisdictionPair");
        wire
    }

    fn admission(wire: Value) -> PendingEntityInputAdmission {
        let input = RuntimeEntityInput::decode(wire).expect("real EntityInput");
        let key = RuntimeEntityKey::new(*input.entity_id(), input.signer_id()).expect("owner");
        let j_prefix_attested = input.j_prefix_attestation().is_some();
        let (_, pending, _) = input.into_parts();
        PendingEntityInputAdmission {
            key,
            j_prefix_attested,
            pending,
        }
    }

    #[test]
    fn account_runs_stop_at_owner_continuation_effect_and_command_boundaries() {
        let fixture = fixture();
        let a = ack(&fixture, 0);
        let b = ack(&fixture, 1);
        let mut effect = a.clone();
        effect["entityTxs"] = json!([fixture["frames"][0]["entityFrames"][2]["txs"][0]]);
        let empty = json!({"entityId":a["entityId"],"signerId":a["signerId"],"entityTxs":[]});
        let mut mixed = empty.clone();
        mixed["entityTxs"] = json!([a["entityTxs"][0],
            {"type":"chat","data":{"from":a["signerId"],"message":"boundary"}}]);
        let wires = [
            a.clone(),
            a.clone(),
            b,
            a.clone(),
            empty,
            a.clone(),
            effect,
            a.clone(),
            mixed,
            a.clone(),
            a,
        ];
        let rows = wires.into_iter().map(admission).collect::<Vec<_>>();
        let expected = [
            (0, 2),
            (2, 1),
            (3, 1),
            (4, 0),
            (5, 1),
            (6, 1),
            (7, 1),
            (8, 2),
            (9, 2),
        ]
        .map(|(index, len)| (rows[index].key.clone(), len));
        let runs = batch(rows)
            .map(|row| (row.key, row.pending.len()))
            .collect::<Vec<_>>();
        assert_eq!(runs, expected);
    }

    #[test]
    fn account_runs_preserve_full_wire_order_and_pending_only_deduplication() {
        let a = ack(&fixture(), 0);
        let mut b = a.clone();
        b["entityTxs"][0]["data"]["ack"]["frameHanko"] = json!("0x0506");
        let mut c = a.clone();
        c["entityTxs"][0]["data"]["ack"]["frameHanko"] = json!("0x0708");
        let wires = [b.clone(), a.clone(), c, b];
        let mut expected = VecDeque::from(admission(a.clone()).pending);
        let mut actual = expected.clone();
        for row in wires.clone().into_iter().map(admission) {
            append_entity_pending_work(&mut expected, row.pending).expect("individual admission");
        }
        let mut runs = batch(wires.into_iter().map(admission).collect());
        let run = runs.next().expect("one Account run");
        assert!(runs.next().is_none());
        assert_eq!(
            run.pending.len(),
            4,
            "deduplication belongs to the Entity mempool"
        );
        append_entity_pending_work(&mut actual, run.pending).expect("batched admission");
        assert_eq!(actual.len(), 3);
        assert!(
            actual
                .iter()
                .map(account_input_wire_digest)
                .eq(expected.iter().map(account_input_wire_digest))
        );
        let committed = actual.pop_front().expect("committed ACK");
        append_entity_pending_work(&mut actual, admission(a).pending).expect("late retry");
        assert_eq!(actual.len(), 3);
        assert_eq!(
            account_input_wire_digest(actual.back().expect("re-admitted ACK")),
            account_input_wire_digest(&committed),
        );
    }
}
