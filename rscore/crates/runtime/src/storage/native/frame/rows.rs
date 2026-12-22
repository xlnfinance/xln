use serde_json::Value;
use xln_rscore_protocol::hex_util::encode_hex_prefixed;

use super::types::{Digest, RuntimeFrameCodecError, RuntimeFrameEntityHash, TouchedAccount};
use super::value::{number, object, text};

pub(super) fn canonical_entity_hashes(
    rows: &[RuntimeFrameEntityHash],
) -> Result<Value, RuntimeFrameCodecError> {
    let mut rows = rows.iter().collect::<Vec<_>>();
    rows.sort_by_key(|row| row.entity_id);
    if let Some(pair) = rows
        .windows(2)
        .find(|pair| pair[0].entity_id == pair[1].entity_id)
    {
        return Err(RuntimeFrameCodecError::DuplicateEntity(
            encode_hex_prefixed(&pair[0].entity_id),
        ));
    }
    rows.into_iter()
        .map(|row| {
            Ok(object(vec![
                ("entityId", text(encode_hex_prefixed(&row.entity_id))),
                ("hash", text(encode_hex_prefixed(&row.hash))),
                (
                    "cellCount",
                    number("canonicalEntityHashes.cellCount", row.cell_count)?,
                ),
            ]))
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Value::Array)
}

fn tagged_map(rows: Vec<(Value, Value)>) -> Value {
    object(vec![
        ("__xlnType", text("Map")),
        (
            "value",
            Value::Array(
                rows.into_iter()
                    .map(|(key, value)| Value::Array(vec![key, value]))
                    .collect(),
            ),
        ),
    ])
}

pub(super) fn context_refs(
    rows: &[(String, Digest)],
) -> Result<Option<Value>, RuntimeFrameCodecError> {
    let mut rows = rows.to_vec();
    rows.sort_by(|left, right| left.0.cmp(&right.0));
    if let Some(pair) = rows.windows(2).find(|pair| pair[0].0 == pair[1].0) {
        return Err(RuntimeFrameCodecError::DuplicateContext(pair[0].0.clone()));
    }
    Ok((!rows.is_empty()).then(|| {
        tagged_map(
            rows.into_iter()
                .map(|(key, hash)| (text(key), text(encode_hex_prefixed(&hash))))
                .collect(),
        )
    }))
}

pub(super) fn touched_accounts(rows: &[TouchedAccount]) -> Value {
    Value::Array(
        rows.iter()
            .map(|row| {
                object(vec![
                    ("entityId", text(&row.entity_id)),
                    ("counterpartyId", text(&row.counterparty_id)),
                ])
            })
            .collect(),
    )
}

pub(super) fn sorted_strings(values: &[String]) -> Value {
    let mut values = values.to_vec();
    values.sort();
    values.dedup();
    Value::Array(values.into_iter().map(text).collect())
}
