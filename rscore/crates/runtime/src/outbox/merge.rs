//! Equal rows of an outbox become one. Twin of TypeScript `buildPendingNetworkOutputs`.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::transport::msgpack::encode_transport;

pub(crate) fn invalid(reason: &str) -> String {
    format!("RECOVERY_OUTBOX_{reason}")
}

pub(crate) fn bytes(value: &Value) -> Result<Vec<u8>, String> {
    encode_transport(value).map_err(|error| invalid(&format!("ENCODE:{error}")))
}

pub(crate) fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str, String> {
    value[field]
        .as_str()
        .ok_or_else(|| invalid(&format!("FIELD_INVALID:{field}")))
}

pub(crate) fn number(value: &Value, field: &str) -> Result<u64, String> {
    value[field]
        .as_u64()
        .filter(|value| *value <= 9_007_199_254_740_991)
        .ok_or_else(|| invalid(&format!("FIELD_INVALID:{field}")))
}

pub(crate) fn canonical_runtime_id(value: &str) -> bool {
    value.len() == 42
        && value.starts_with("0x")
        && value[2..]
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn normalized(value: &Value) -> String {
    value.as_str().unwrap_or("").trim().to_lowercase()
}

fn map_keys(value: &Value) -> Result<Vec<String>, String> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    if value["__xlnType"] != "Map" {
        return Err(invalid("IDENTITY_MAP_INVALID"));
    }
    let mut keys = value["value"]
        .as_array()
        .ok_or_else(|| invalid("IDENTITY_MAP_INVALID"))?
        .iter()
        .map(|row| {
            row[0]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| invalid("IDENTITY_MAP_KEY_INVALID"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    keys.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    Ok(keys)
}

fn leader_identity(vote: &Value) -> Result<Value, String> {
    if vote.is_null() {
        return Ok(Value::Null);
    }
    let mut prepared = vote["preparedFrame"].clone();
    if let Some(frame) = prepared.as_object_mut() {
        frame.remove("hankos");
        if let Some(leader) = frame.get_mut("leader").and_then(Value::as_object_mut) {
            leader.remove("relayCertificate");
        }
    }
    Ok(json!([
        text(vote, "voterId")?.to_lowercase(),
        normalized(&vote["entityId"]),
        vote["targetHeight"],
        vote["previousFrameHash"],
        vote["fromView"],
        vote["toView"],
        normalized(&vote["previousLeaderId"]),
        normalized(&vote["nextLeaderId"]),
        prepared,
    ]))
}

pub(crate) fn has_account_proposals(value: &Value) -> bool {
    value["entityTxs"].as_array().is_some_and(|txs| {
        !txs.is_empty()
            && txs.iter().all(|tx| {
                tx["type"] == "accountInput"
                    && tx["data"]["kind"] == "ack_frame"
                    && tx["data"]["proposal"].is_object()
            })
    })
}

/// Structural equivalent of TS buildRouteOutputKey. Canonical tx/vote bodies
/// replace their hashes here: this preserves identity without a second digest
/// implementation. AP identity deliberately excludes ACK/signature/source-frame
/// evidence; that complete evidence is checked separately before retention.
pub(crate) fn route_identity(value: &Value) -> Result<Vec<u8>, String> {
    let empty = Vec::new();
    let txs = value.get("entityTxs").map_or(Ok(&empty), |txs| {
        txs.as_array().ok_or_else(|| invalid("ENTITY_TXS_INVALID"))
    })?;
    let entity = text(value, "entityId")?.to_lowercase();
    let signer = normalized(&value["signerId"]);
    if has_account_proposals(value) {
        let proposals = txs
            .iter()
            .map(|tx| {
                let data = &tx["data"];
                let frame = &data["proposal"]["frame"];
                Ok(json!([
                    text(data, "fromEntityId")?.to_lowercase(),
                    text(data, "toEntityId")?.to_lowercase(),
                    number(frame, "height")?,
                    text(frame, "stateHash")?.to_lowercase()
                ]))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let from = normalized(&value["from"]);
        return bytes(&json!([
            "ap",
            entity,
            signer,
            if canonical_runtime_id(&from) {
                from
            } else {
                String::new()
            },
            proposals
        ]));
    }
    let frame = &value["proposedFrame"];
    let precommit = &value["hashPrecommitFrame"];
    let tx_bodies = txs
        .iter()
        .map(|tx| json!([tx["type"], tx["data"]]))
        .collect::<Vec<_>>();
    bytes(&json!([
        "ro",
        [
            value["sourceRuntimeFrame"]["height"],
            value["sourceRuntimeFrame"]["timestamp"]
        ],
        entity,
        signer,
        value["from"].as_str().unwrap_or(""),
        if frame.is_null() {
            Value::Null
        } else {
            json!([frame["height"], frame["hash"]])
        },
        if precommit.is_null() {
            Value::Null
        } else {
            json!([
                precommit["height"],
                precommit["frameHash"],
                map_keys(&value["hashPrecommits"])?
            ])
        },
        leader_identity(&value["leaderTimeoutVote"])?,
        map_keys(&value["jPrefixAttestations"])?,
        tx_bodies
    ]))
}

fn map_rows(value: &Value) -> Result<&[Value], String> {
    if value.is_null() {
        return Ok(&[]);
    }
    if value["__xlnType"] != "Map" {
        return Err(invalid("MERGE_MAP_INVALID"));
    }
    value["value"]
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| invalid("MERGE_MAP_INVALID"))
}

fn split_lanes(mut value: Value) -> Result<Vec<Value>, String> {
    let object = value
        .as_object_mut()
        .ok_or_else(|| invalid("OUTPUT_OBJECT_INVALID"))?;
    let txs = object.remove("entityTxs").unwrap_or_else(|| json!([]));
    let proposed = object.remove("proposedFrame");
    let precommits = object.remove("hashPrecommits").unwrap_or(Value::Null);
    let precommit_frame = object.remove("hashPrecommitFrame");
    let attestations = object.remove("jPrefixAttestations").unwrap_or(Value::Null);
    let vote = object.remove("leaderTimeoutVote");
    let mut lanes = Vec::new();
    let mut append = |field: &str, payload: Value| {
        let mut lane = value.clone();
        lane[field] = payload;
        lanes.push(lane);
    };
    if let Some(proposed) = proposed {
        append("proposedFrame", proposed);
    }
    if !map_rows(&precommits)?.is_empty() {
        let frame = precommit_frame.ok_or_else(|| invalid("PRECOMMIT_FRAME_REFERENCE_MISSING"))?;
        let mut lane = value.clone();
        lane["hashPrecommitFrame"] = frame;
        lane["hashPrecommits"] = precommits;
        lanes.push(lane);
    } else if precommit_frame.is_some() {
        return Err(invalid("PRECOMMIT_FRAME_REFERENCE_WITHOUT_SIGNATURES"));
    }
    if let Some(vote) = vote {
        let mut lane = value.clone();
        lane["leaderTimeoutVote"] = vote;
        lanes.push(lane);
    }
    for row in map_rows(&attestations)? {
        let mut lane = value.clone();
        lane["jPrefixAttestations"] = json!({"__xlnType":"Map","value":[row]});
        lanes.push(lane);
    }
    if !txs
        .as_array()
        .ok_or_else(|| invalid("ENTITY_TXS_INVALID"))?
        .is_empty()
        || lanes.is_empty()
    {
        value["entityTxs"] = txs;
        lanes.push(value);
    }
    Ok(lanes)
}

pub(crate) fn proposal_rank(value: &Value) -> usize {
    value["entityTxs"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|tx| {
            let proposal = &tx["data"]["proposal"];
            usize::from(
                proposal["frameHanko"]
                    .as_str()
                    .is_some_and(|hanko| !hanko.is_empty()),
            ) + usize::from(proposal["disputeHanko"].is_object())
                + usize::from(tx["data"]["openingRefusal"].is_string())
        })
        .sum()
}

fn merge_precommits(existing: &Value, incoming: &Value) -> Result<Value, String> {
    let mut merged = BTreeMap::new();
    for value in [existing, incoming] {
        let mut normalized_keys = std::collections::BTreeSet::new();
        for row in map_rows(value)? {
            let signer = normalized(&row[0]);
            if !normalized_keys.insert(signer.clone()) {
                return Err(invalid("PRECOMMIT_DUPLICATE_SIGNER"));
            }
            if let Some(previous) = merged.insert(signer, row[1].clone())
                && bytes(&previous)? != bytes(&row[1])?
            {
                return Err(invalid("PRECOMMIT_EQUIVOCATION"));
            }
        }
    }
    Ok(json!({"__xlnType":"Map","value":merged.into_iter().collect::<Vec<_>>() }))
}

fn merge_ordinary(existing: &mut Value, incoming: Value) -> Result<(), String> {
    if (!existing["leaderTimeoutVote"].is_null() || !incoming["leaderTimeoutVote"].is_null())
        && bytes(&existing["leaderTimeoutVote"])? != bytes(&incoming["leaderTimeoutVote"])?
    {
        return Err(invalid("LEADER_VOTE_EQUIVOCATION"));
    }
    if let Some(txs) = incoming["entityTxs"]
        .as_array()
        .filter(|txs| !txs.is_empty())
    {
        let mut merged = existing["entityTxs"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        merged.extend(txs.iter().cloned());
        existing["entityTxs"] = Value::Array(merged);
    }
    if !map_rows(&incoming["hashPrecommits"])?.is_empty() {
        if incoming["hashPrecommitFrame"].is_null() {
            return Err(invalid("PRECOMMIT_FRAME_REFERENCE_MISSING"));
        }
        if !existing["hashPrecommitFrame"].is_null()
            && bytes(&existing["hashPrecommitFrame"])? != bytes(&incoming["hashPrecommitFrame"])?
        {
            return Err(invalid("PRECOMMIT_FRAME_CONFLICT"));
        }
        existing["hashPrecommitFrame"] = incoming["hashPrecommitFrame"].clone();
        existing["hashPrecommits"] =
            merge_precommits(&existing["hashPrecommits"], &incoming["hashPrecommits"])?;
    }
    let is_commit = |frame: &Value| {
        frame["hankos"]
            .as_array()
            .is_some_and(|hankos| hankos.len() == 1)
    };
    if !incoming["proposedFrame"].is_null()
        && (existing["proposedFrame"].is_null()
            || (is_commit(&incoming["proposedFrame"]) && !is_commit(&existing["proposedFrame"])))
    {
        existing["proposedFrame"] = incoming["proposedFrame"].clone();
    }
    Ok(())
}

/// TS buildPendingNetworkOutputs: split delivery lanes, fold into the first
/// accepted position, and select complete proposal evidence without mixing
/// signatures from different envelopes.
pub(crate) fn merge_rows(outputs: Vec<Value>) -> Result<Vec<Value>, String> {
    let mut indexes = BTreeMap::new();
    let mut merged: Vec<Value> = Vec::new();
    for output in outputs {
        for incoming in split_lanes(output)? {
            let identity = route_identity(&incoming)?;
            let is_proposal = has_account_proposals(&incoming);
            let key = (text(&incoming, "runtimeId")?.to_owned(), identity);
            if let Some(index) = indexes.get(&key).copied() {
                let existing = &mut merged[index];
                if is_proposal {
                    let rank = proposal_rank(&incoming).cmp(&proposal_rank(existing));
                    let frame = |value: &Value| -> Result<(u64, u64), String> {
                        Ok((
                            number(&value["sourceRuntimeFrame"], "height")?,
                            number(&value["sourceRuntimeFrame"], "timestamp")?,
                        ))
                    };
                    let replace = rank.is_gt()
                        || (rank.is_eq()
                            && (frame(&incoming)? > frame(existing)?
                                || bytes(&incoming)? < bytes(existing)?));
                    if replace {
                        *existing = incoming;
                    }
                } else {
                    merge_ordinary(existing, incoming)?;
                }
            } else {
                indexes.insert(key, merged.len());
                merged.push(incoming);
            }
        }
    }
    // One slot per target and kind: a Hub with that many offline peers
    // reaches any fixed count organically. The outputs are committed, so
    // they are retained whatever their number. Backpressure applies where new
    // local work is admitted (`ResidentRuntimeService::admit_local_entity_inputs`).
    Ok(merged)
}
