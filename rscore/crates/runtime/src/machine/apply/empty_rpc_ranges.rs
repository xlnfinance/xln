use std::collections::BTreeMap;

use serde_json::{Map, Value};

use super::{RuntimeMachineError, parse_hex32};
use crate::EmptyRpcRange;

pub(super) fn stored(
    history: Option<&Map<String, Value>>,
    tip: u64,
    hashes: &BTreeMap<u64, Value>,
    events: &BTreeMap<u64, Value>,
) -> Result<Vec<EmptyRpcRange>, RuntimeMachineError> {
    let Some(history) = history.filter(|data| data.contains_key("emptyRpcRanges")) else {
        return Ok(Vec::new());
    };
    let invalid = |e: crate::JWatcherError| RuntimeMachineError::ReplicaMetadata(e.to_string());
    let ranges = EmptyRpcRange::read(history).map_err(invalid)?;
    EmptyRpcRange::validate_order(&ranges, tip).map_err(invalid)?;
    let hash = hashes.get(&tip).and_then(Value::as_str);
    if hash.and_then(parse_hex32).is_none()
        || hash != history.get("tipBlockHash").and_then(Value::as_str)
        || ranges.windows(2).any(|p| adjacent(&p[0], &p[1]))
        || ranges
            .iter()
            .any(|r| events.range(r.from..=r.to).next().is_some())
    {
        return Err(RuntimeMachineError::ReplicaMetadata(
            "J_HISTORY_RPC_RANGES_NOT_CANONICAL".into(),
        ));
    }
    Ok(ranges)
}

fn adjacent(left: &EmptyRpcRange, right: &EmptyRpcRange) -> bool {
    left.to + 1 == right.from && left.scope_hash == right.scope_hash
}

fn append(out: &mut Vec<EmptyRpcRange>, range: EmptyRpcRange) {
    if let Some(last) = out.last_mut()
        && adjacent(last, &range)
    {
        last.to = range.to;
    } else {
        out.push(range);
    }
}

// A different filter replaces just the heights it actually read. Keep both
// sides of a split even if all the block hashes match the earlier read.
fn overlay(previous: Vec<EmptyRpcRange>, incoming: &[EmptyRpcRange]) -> Vec<EmptyRpcRange> {
    let mut old = previous.into_iter().peekable();
    let mut out = Vec::new();
    for &new in incoming {
        while let Some(range) = old.next_if(|r| r.to < new.from) {
            append(&mut out, range);
        }
        if let Some(&range) = old.peek().filter(|r| r.from < new.from) {
            append(
                &mut out,
                EmptyRpcRange {
                    to: new.from - 1,
                    ..range
                },
            );
        }
        while old.next_if(|r| r.to <= new.to).is_some() {}
        if let Some(range) = old.peek_mut() {
            range.from = range.from.max(new.to + 1);
        }
        append(&mut out, new);
    }
    for range in old {
        append(&mut out, range);
    }
    out
}

pub(super) fn record(
    previous: Vec<EmptyRpcRange>,
    incoming: &[EmptyRpcRange],
    finalized: u64,
    events: &BTreeMap<u64, Value>,
) -> Vec<EmptyRpcRange> {
    let mut out = Vec::new();
    for mut range in overlay(previous, incoming) {
        if range.to <= finalized {
            continue;
        }
        range.from = range.from.max(finalized + 1);
        // A later empty read in a different scope cannot erase a known event.
        for (&height, _) in events.range(range.from..=range.to) {
            if range.from < height {
                out.push(EmptyRpcRange {
                    to: height - 1,
                    ..range
                });
            }
            range.from = height + 1;
        }
        if range.from <= range.to {
            out.push(range);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::{prune_finalized_j_history, record_j_observation, render_word};
    use super::*;
    use crate::machine::tests::{entity_signer_id, owner_bytes, replica};

    fn range(from: u64, to: u64, scope: u8) -> EmptyRpcRange {
        EmptyRpcRange {
            from,
            to,
            scope_hash: [scope; 32],
        }
    }

    #[test]
    fn changing_scope_preserves_both_sides_and_cannot_hide_a_known_event() {
        let old = vec![range(1, 8, 1)];
        let events = BTreeMap::from([(4, json!({"jHeight": 4}))]);
        assert_eq!(
            record(old.clone(), &[range(3, 6, 2)], 0, &events),
            vec![
                range(1, 2, 1),
                range(3, 3, 2),
                range(5, 6, 2),
                range(7, 8, 1)
            ]
        );
        assert_eq!(
            record(old, &[range(2, 3, 2), range(5, 6, 2)], 2, &events),
            vec![range(3, 3, 2), range(5, 6, 2), range(7, 8, 1)]
        );
    }

    #[test]
    fn noncanonical_stored_evidence_is_rejected() {
        let mut history = Map::from_iter([("tipBlockHash".into(), json!(render_word(&[8; 32])))]);
        let hashes = BTreeMap::from([(8, json!(render_word(&[8; 32])))]);
        let events = BTreeMap::from([(4, json!({"jHeight": 4}))]);
        EmptyRpcRange::write(&mut history, &[range(1, 4, 1), range(5, 8, 1)]);
        assert!(stored(Some(&history), 8, &hashes, &BTreeMap::new()).is_err());
        EmptyRpcRange::write(&mut history, &[range(1, 8, 1)]);
        assert!(stored(Some(&history), 8, &hashes, &events).is_err());
        assert!(stored(Some(&history), 8, &BTreeMap::new(), &BTreeMap::new()).is_err());
    }

    #[test]
    fn empty_rpc_ranges_are_coalesced_only_in_history_and_pruned_at_finality() {
        let mut runtime = replica(crate::RuntimeLimits::hlt()).unwrap();
        let (mut state, mut live) = runtime
            .take_entity_slot(&owner_bytes(), &entity_signer_id())
            .unwrap();
        let address = format!("0x{}", "88".repeat(20));
        live.entity_consensus.state.authority.config.jurisdiction = Some(
            crate::canonical_value_from_tagged_json(
                &json!({"chainId": 31337, "depositoryAddress": address}),
            )
            .unwrap(),
        );
        let data = json!({
            "entityId": render_word(&owner_bytes()), "signerId": entity_signer_id(),
            "jurisdictionRef": format!("stack:31337:{address}"), "coveredFrom": 1,
            "scannedThroughHeight": 8, "tipBlockHash": render_word(&[8; 32]),
            "headers": [{"jHeight": 3, "jBlockHash": render_word(&[3; 32])}],
            "blocks": [], "emptyRpcRanges": [
                {"from": 1, "to": 4, "scopeHash": render_word(&[1; 32])},
                {"from": 5, "to": 8, "scopeHash": render_word(&[1; 32])},
            ],
        });
        let page = crate::decode_observe_j_range(&data).unwrap();
        let read = |metadata: &Value| {
            EmptyRpcRange::read(metadata["jHistory"].as_object().unwrap()).unwrap()
        };
        for _ in 0..2 {
            record_j_observation(&mut state, &mut live, &page).unwrap();
            assert_eq!(read(&live.replica_metadata), vec![range(1, 8, 1)]);
        }
        assert_eq!(crate::encode_observe_j_range(&page).unwrap(), data);
        prune_finalized_j_history(&mut live.replica_metadata, 3).unwrap();
        assert_eq!(read(&live.replica_metadata), vec![range(4, 8, 1)]);
        prune_finalized_j_history(&mut live.replica_metadata, 8).unwrap();
        assert!(
            live.replica_metadata["jHistory"]
                .get("emptyRpcRanges")
                .is_none()
        );
    }
}
