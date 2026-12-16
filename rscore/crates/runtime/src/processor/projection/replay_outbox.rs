//! Recovery may retire remote outputs, but cannot manufacture prior evidence.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::outbox::{
    bytes, canonical_runtime_id, has_account_proposals, invalid, number, proposal_rank,
    route_identity, text,
};
use crate::storage::native::RecoveredWalFrame;
use crate::transport::msgpack::encode_framed;

#[derive(Debug, Default)]
pub(crate) struct RetainedReplayOutbox {
    rows: Vec<Value>,
}

impl RetainedReplayOutbox {
    pub(super) fn from_live(rows: Vec<Value>) -> Self {
        Self { rows }
    }

    pub(crate) fn into_values(self) -> Vec<Value> {
        self.rows
    }
}

fn decode(row: &[u8], height: u64) -> Result<Value, String> {
    let value =
        crate::decode_storage_payload(row).map_err(|error| invalid(&format!("DECODE:{error}")))?;
    let source_height = number(&value["sourceRuntimeFrame"], "height")?;
    number(&value["sourceRuntimeFrame"], "timestamp")?;
    if source_height > height || !canonical_runtime_id(text(&value, "runtimeId")?) {
        return Err(invalid("SOURCE_FRAME_INVALID"));
    }
    let canonical = encode_framed(&value).map_err(|error| invalid(&format!("ENCODE:{error}")))?;
    if canonical != row {
        return Err(invalid("ROW_NONCANONICAL"));
    }
    Ok(value)
}

pub(crate) fn recorded_outbox_needs_prior(
    height: u64,
    recorded: &[Vec<u8>],
) -> Result<bool, String> {
    let mut needs_prior = false;
    for (position, row) in recorded.iter().enumerate() {
        let value = decode(row, height)?;
        // Without an older anchor only a leading proposal can occupy a
        // previous slot. Genesis has no durable frame zero to consult.
        needs_prior |= number(&value["sourceRuntimeFrame"], "height")? < height
            || (position == 0 && height > 1 && has_account_proposals(&value));
    }
    Ok(needs_prior)
}

fn financial_evidence(value: &Value) -> Result<Vec<u8>, String> {
    let mut evidence = value.clone();
    evidence["runtimeId"] = Value::String(String::new());
    bytes(&evidence)
}

type PriorRows = BTreeMap<Vec<u8>, (usize, Value, Vec<u8>)>;

fn rebound(verified: &Value, current: &Value) -> Value {
    let mut retained = verified.clone();
    retained["runtimeId"] = current["runtimeId"].clone();
    retained
}

// New keys append. Before a retained row, a current proposal can only
// replace a prior slot. Gaps between those slots reflect transport delivery.
// Never take new evidence from the recording, even on a route change.
fn select_reissued_slots(
    prior: &PriorRows,
    gap: &[Vec<u8>],
    height: u64,
    mut left: Option<usize>,
    right: Option<usize>,
) -> Result<Vec<Value>, String> {
    let mut slots = Vec::new();
    for row in gap {
        let current = decode(row, height)?;
        let Some((index, verified, _)) = prior.get(&route_identity(&current)?) else {
            break;
        };
        if !has_account_proposals(&current)
            || left.is_some_and(|start| *index <= start)
            || right.is_some_and(|end| *index >= end)
            || proposal_rank(&current) < proposal_rank(verified)
        {
            break;
        }
        slots.push(rebound(verified, &current));
        left = Some(*index);
    }
    // A bounded gap consists entirely of replacements. In the final gap
    // only the increasing prefix can be retained before fresh appends.
    if right.is_some() && slots.len() != gap.len() {
        slots.clear();
    }
    Ok(slots)
}

/// Previous is the actual immediately preceding native WAL frame. A recorded
/// old row can only select a strictly ordered subset of that evidence. Only
/// runtimeId may change: signer, ACK/proposal, payload and origin stay exact.
/// Current-origin rows are never used to manufacture newly generated outputs.
pub(crate) fn select_retained_replay_outbox(
    height: u64,
    previous: &RecoveredWalFrame,
    recorded: &[Vec<u8>],
) -> Result<RetainedReplayOutbox, String> {
    if previous.height.checked_add(1) != Some(height) {
        return Err(invalid("PRIOR_HEIGHT_INVALID"));
    }
    let mut prior = BTreeMap::new();
    for (index, row) in previous.outputs.iter().enumerate() {
        let value = decode(row, previous.height)?;
        let evidence = financial_evidence(&value)?;
        if prior
            .insert(route_identity(&value)?, (index, value, evidence))
            .is_some()
        {
            return Err(invalid("PRIOR_IDENTITY_AMBIGUOUS"));
        }
    }
    let mut rows = Vec::new();
    let mut prior_index = None;
    let mut gap_start = 0;
    for (position, row) in recorded.iter().enumerate() {
        let value = decode(row, height)?;
        if number(&value["sourceRuntimeFrame"], "height")? == height {
            continue;
        }
        let (index, verified, evidence) = prior
            .get(&route_identity(&value)?)
            .ok_or_else(|| invalid("RETAINED_OUTPUT_UNPROVEN"))?;
        if financial_evidence(&value)? != *evidence {
            return Err(invalid("RETAINED_OUTPUT_UNPROVEN"));
        }
        if prior_index.is_some_and(|prior| *index <= prior) {
            return Err(invalid("RETAINED_ORDER_INVALID"));
        }
        if gap_start < position {
            rows.extend(select_reissued_slots(
                &prior,
                &recorded[gap_start..position],
                height,
                prior_index,
                Some(*index),
            )?);
        }
        gap_start = position + 1;
        prior_index = Some(*index);
        rows.push(rebound(verified, &value));
    }
    if gap_start < recorded.len() && prior_index.map_or(0, |i| i + 1) < prior.len() {
        rows.extend(select_reissued_slots(
            &prior,
            &recorded[gap_start..],
            height,
            prior_index,
            None,
        )?);
    }
    Ok(RetainedReplayOutbox { rows })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::outbox::merge_rows;

    fn output(height: u64, proposal: u64) -> Value {
        json!({"runtimeId":format!("0x{}", "11".repeat(20)),
            "entityId":format!("0x{}", "22".repeat(32)), "signerId":"signer",
            "from":format!("0x{}", "33".repeat(20)),
            "sourceRuntimeFrame":{"height":height,"timestamp":height * 100},
            "entityTxs":[{"type":"accountInput","data":{"kind":"ack_frame",
                "fromEntityId":format!("0x{}", "44".repeat(32)),
                "toEntityId":format!("0x{}", "22".repeat(32)),
                "ack":{"height":proposal-1,"frameHash":"ack-hash","frameHanko":"ack-proof"},
                "proposal":{"frame":{"height":proposal,"stateHash":"proposal-hash",
                    "accountTxs":[{"type":"request_collateral","data":{"amount":"7"}}]},
                    "frameHanko":"proposal-proof"}}}]})
    }

    fn encoded(values: &[Value]) -> Vec<Vec<u8>> {
        values
            .iter()
            .map(|value| encode_framed(value).unwrap())
            .collect()
    }

    fn previous(values: &[Value]) -> RecoveredWalFrame {
        RecoveredWalFrame {
            height: 71,
            frame_bytes: Vec::new(),
            outputs: encoded(values),
            entity_contexts: Default::default(),
        }
    }

    #[test]
    fn retained_outbox_can_cross_the_live_admission_limit() {
        let rows = (1..=10_001)
            .map(|i| {
                json!({
                    "runtimeId": format!("0x{i:040x}"),
                    "entityId": format!("0x{i:064x}"),
                    "signerId": "signer",
                    "sourceRuntimeFrame": {"height": 1, "timestamp": 100},
                    "entityTxs": []
                })
            })
            .collect();
        let merged = merge_rows(rows).unwrap();
        assert_eq!(merged.len(), 10_001);
        assert_eq!(merged[10_000]["runtimeId"], format!("0x{:040x}", 10_001));
    }

    #[test]
    fn reissued_proposals_keep_slots_across_transport_retirement() {
        let first = output(71, 5);
        let second = output(71, 7);
        let anchor = output(71, 8);
        let prior = previous(&[
            output(71, 4),
            first.clone(),
            output(71, 6),
            second.clone(),
            anchor.clone(),
        ]);
        let live = vec![output(72, 5), output(72, 7), anchor.clone()];
        let selected = select_retained_replay_outbox(72, &prior, &encoded(&live))
            .unwrap()
            .into_values();
        assert_eq!(selected, vec![first, second, anchor.clone()]);
        assert_ne!(merge_rows(selected.clone()).unwrap(), live);
        let mut replay = selected;
        replay.extend([output(72, 7), output(72, 5)]);
        assert_eq!(merge_rows(replay).unwrap(), live);
        for rows in [
            vec![output(72, 7), output(72, 5), anchor.clone()],
            vec![output(72, 5), output(72, 5), anchor.clone()],
            vec![output(72, 9), anchor.clone()],
        ] {
            let retained = select_retained_replay_outbox(72, &prior, &encoded(&rows))
                .unwrap()
                .into_values();
            assert_eq!(retained, vec![anchor.clone()]);
        }
    }

    #[test]
    fn reissued_tail_keeps_slots_before_new_rows_even_without_an_anchor() {
        for mut prior in [vec![], vec![output(71, 3)]] {
            prior.push(output(71, 5));
            for count in 1..=2 {
                if count == 2 {
                    prior.push(output(71, 7));
                }
                let mut issued = vec![output(72, 9)];
                if count == 2 {
                    issued.push(output(72, 7));
                }
                let mut retry = output(72, 5);
                retry["entityTxs"][0]["data"]["proposal"]["frameHanko"] = json!("new-proof");
                issued.push(retry);
                let mut inputs = prior.clone();
                inputs.extend(issued.clone());
                let live = merge_rows(inputs).unwrap();
                let rows = encoded(&live);
                let retained = select_retained_replay_outbox(72, &previous(&prior), &rows)
                    .unwrap()
                    .into_values();
                assert_eq!(retained, prior);
                assert!(recorded_outbox_needs_prior(72, &rows).unwrap());
                let replay = |issued: &[Value]| {
                    let mut inputs = retained.clone();
                    inputs.extend_from_slice(issued);
                    merge_rows(inputs).unwrap()
                };
                assert_eq!(replay(&issued), live);
                issued.pop();
                assert_ne!(replay(&issued), live);
                issued.push(output(72, 5));
                assert_ne!(replay(&issued), live);
            }
        }
    }

    #[test]
    fn reissued_slot_rebinds_transport_without_importing_the_new_signature() {
        let old = output(71, 5);
        let anchor = output(71, 6);
        let prior = previous(&[old.clone(), anchor.clone()]);
        let mut retry = output(72, 5);
        let mut rebound = old;
        let route = json!(format!("0x{}", "aa".repeat(20)));
        retry["runtimeId"] = route.clone();
        rebound["runtimeId"] = route;
        retry["entityTxs"][0]["data"]["proposal"]["frameHanko"] = json!("replacement");
        let live = vec![retry.clone(), anchor.clone()];
        let mut retained = select_retained_replay_outbox(72, &prior, &encoded(&live))
            .unwrap()
            .into_values();
        assert_eq!(retained, vec![rebound, anchor]);
        retained.push(retry);
        assert_eq!(merge_rows(retained).unwrap(), live);
    }

    #[test]
    fn cross_j_r6_h72_retains_only_prior_evidence_with_transport_rebinding() {
        let first = output(70, 5);
        let last = output(71, 6);
        let prior = previous(&[first.clone(), last.clone()]);
        let mut rebound = last.clone();
        rebound["runtimeId"] = json!(format!("0x{}", "aa".repeat(20)));
        let current = output(72, 7);
        let selected =
            select_retained_replay_outbox(72, &prior, &encoded(&[current, rebound.clone()]))
                .unwrap()
                .into_values();
        assert_eq!(selected, vec![rebound]);
        assert!(
            select_retained_replay_outbox(72, &prior, &[])
                .unwrap()
                .into_values()
                .is_empty()
        );
        assert_eq!(
            select_retained_replay_outbox(72, &prior, &encoded(&[first, last]))
                .unwrap()
                .into_values()
                .len(),
            2
        );
    }

    #[test]
    fn cross_j_r6_h72_rejects_forged_or_reordered_retained_evidence() {
        let first = output(70, 5);
        let last = output(71, 6);
        let prior = previous(&[first.clone(), last.clone()]);
        for pointer in [
            "/sourceRuntimeFrame/height",
            "/sourceRuntimeFrame/timestamp",
            "/entityTxs/0/data/proposal/frameHanko",
            "/entityTxs/0/data/ack/frameHanko",
            "/entityTxs/0/data/proposal/frame/accountTxs/0/data/amount",
            "/signerId",
        ] {
            let mut forged = last.clone();
            *forged.pointer_mut(pointer).unwrap() = if pointer.ends_with("height") {
                json!(69)
            } else if pointer.ends_with("timestamp") {
                json!(1)
            } else {
                json!("forged")
            };
            assert!(
                select_retained_replay_outbox(72, &prior, &encoded(&[forged])).is_err(),
                "{pointer}"
            );
        }
        for rows in [
            vec![last.clone(), first.clone()],
            vec![first.clone(), first.clone()],
            vec![output(71, 99)],
        ] {
            assert!(select_retained_replay_outbox(72, &prior, &encoded(&rows)).is_err());
        }
        let mut ambiguous = last.clone();
        ambiguous["entityTxs"][0]["data"]["proposal"]["frameHanko"] = json!("other-proof");
        assert!(
            select_retained_replay_outbox(72, &previous(&[last, ambiguous]), &[])
                .unwrap_err()
                .contains("PRIOR_IDENTITY_AMBIGUOUS")
        );
        assert!(
            select_retained_replay_outbox(73, &prior, &[])
                .unwrap_err()
                .contains("PRIOR_HEIGHT_INVALID")
        );
    }

    #[test]
    fn cross_j_r6_h72_current_rows_never_prove_retention_and_require_valid_origin() {
        let prior = previous(&[]);
        let current = output(72, 6);
        assert!(!recorded_outbox_needs_prior(1, &[]).unwrap());
        assert!(!recorded_outbox_needs_prior(1, &encoded(&[output(1, 6)])).unwrap());
        assert!(recorded_outbox_needs_prior(72, &encoded(std::slice::from_ref(&current))).unwrap());
        assert!(recorded_outbox_needs_prior(72, &encoded(&[output(71, 6)])).unwrap());
        let origin_zero = output(0, 6);
        assert_eq!(
            select_retained_replay_outbox(
                72,
                &previous(std::slice::from_ref(&origin_zero)),
                &encoded(std::slice::from_ref(&origin_zero))
            )
            .unwrap()
            .into_values(),
            vec![origin_zero]
        );
        assert!(
            select_retained_replay_outbox(72, &prior, &encoded(std::slice::from_ref(&current)))
                .unwrap()
                .into_values()
                .is_empty()
        );
        for (pointer, value) in [
            ("/sourceRuntimeFrame/height", json!(73)),
            ("/runtimeId", json!("")),
            ("/runtimeId", json!(format!("0x{}", "AA".repeat(20)))),
        ] {
            let mut invalid = current.clone();
            *invalid.pointer_mut(pointer).unwrap() = value;
            assert!(
                recorded_outbox_needs_prior(72, &encoded(&[output(71, 6), invalid.clone()]))
                    .is_err()
            );
            assert!(select_retained_replay_outbox(72, &prior, &encoded(&[invalid])).is_err());
        }
        assert!(select_retained_replay_outbox(72, &prior, &encoded(&[output(71, 6)])).is_err());
    }
}
