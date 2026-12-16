use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::{Map, Value};

use super::RuntimeTransportError;
use crate::outbox::{AtomicPair, RemoteRow, delivery_units};

const RUNTIME_ID_BYTES: usize = 20;
const ENTITY_ID_BYTES: usize = 32;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectRoute {
    pub target_runtime_id: String,
    pub url: String,
}

#[derive(Clone, Debug, Default)]
pub struct DirectRouteTable(Arc<BTreeMap<String, String>>);

impl DirectRouteTable {
    pub fn new(
        routes: impl IntoIterator<Item = DirectRoute>,
    ) -> Result<Self, RuntimeTransportError> {
        let mut output = BTreeMap::new();
        for route in routes {
            let target = normalize_runtime_id(&route.target_runtime_id)?;
            if !(route.url.starts_with("ws://") || route.url.starts_with("wss://")) {
                return Err(RuntimeTransportError::Route(format!("url:{}", route.url)));
            }
            if output.insert(target.clone(), route.url).is_some() {
                return Err(RuntimeTransportError::Route(format!("duplicate:{target}")));
            }
        }
        Ok(Self(Arc::new(output)))
    }

    pub(super) fn url(&self, target: &str) -> Result<&str, RuntimeTransportError> {
        self.0
            .get(target)
            .map(String::as_str)
            .ok_or_else(|| RuntimeTransportError::Route(format!("missing:{target}")))
    }

    pub(crate) fn contains(&self, target: &str) -> bool {
        self.0.contains_key(target)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct OutboundEnvelope {
    pub target_runtime_id: String,
    pub source_height: u64,
    pub source_timestamp: u64,
    pub entity_id: Option<String>,
    pub transaction_count: u64,
    pub value: Value,
    pub row_positions: Vec<usize>,
    /// Wire projection strips source metadata. Only these exact ordered
    /// durable bytes may be retired by a late socket completion.
    pub durable_digest: [u8; 32],
    pub row_count: usize,
    pub durable_bytes: usize,
}

pub(crate) struct PreparedEnvelopeBatch {
    pub envelopes: Vec<OutboundEnvelope>,
    /// Places in the durable frame of the rows that wait for another one and are in no envelope.
    pub held: Vec<usize>,
    pub held_targets: std::collections::BTreeSet<String>,
    pub held_bytes: usize,
    pub row_count: usize,
    pub bytes: usize,
}

impl PreparedEnvelopeBatch {
    /// Atomic cohorts share the publishing Runtime's durable frame, as TS
    /// dispatch does. Original signed Account proposals and WAL rows stay exact.
    pub(super) fn bind_publication_frame(&mut self, height: u64, timestamp: u64) {
        for envelope in &mut self.envelopes {
            if envelope.value.get("atomicCrossJurisdictionPair").is_some() {
                envelope.source_height = height;
                envelope.source_timestamp = timestamp;
                envelope.value["sourceRuntimeHeight"] = Value::from(height);
                envelope.value["sourceRuntimeTimestamp"] = Value::from(timestamp);
            }
        }
    }
}

pub(super) fn prepare_envelopes(
    source_runtime_id: &str,
    rows: &[Vec<u8>],
    local_entity_signers: &BTreeMap<String, String>,
    max_rows: usize,
    max_plaintext_bytes: usize,
) -> Result<PreparedEnvelopeBatch, RuntimeTransportError> {
    let values = rows
        .iter()
        .enumerate()
        .map(|(index, row)| {
            crate::decode_storage_payload(row)
                .map_err(|error| RuntimeTransportError::Outbox(format!("row={index}:{error}")))
        })
        .collect::<Result<Vec<_>, _>>()?;
    prepare_envelopes_from_values(
        source_runtime_id,
        rows,
        values,
        local_entity_signers,
        max_rows,
        max_plaintext_bytes,
    )
}

/// Prepare immediate publication from the exact values that produced the
/// synced outbox rows. `rows` remain the sole authority for byte counts and
/// recovery; this transient path only deletes an encode-then-decode roundtrip.
pub(super) fn prepare_envelopes_from_values(
    source_runtime_id: &str,
    rows: &[Vec<u8>],
    values: Vec<Value>,
    local_entity_signers: &BTreeMap<String, String>,
    max_rows: usize,
    max_plaintext_bytes: usize,
) -> Result<PreparedEnvelopeBatch, RuntimeTransportError> {
    if values.len() != rows.len() {
        return Err(RuntimeTransportError::Outbox(format!(
            "resident-row-count:{}:{}",
            values.len(),
            rows.len()
        )));
    }
    let source = normalize_runtime_id(source_runtime_id)?;
    let mut remote = Vec::with_capacity(values.len());
    for (index, value) in values.into_iter().enumerate() {
        remote.extend(remote_row(&source, local_entity_signers, index, value)?);
    }
    let row_count = remote.len();
    let bytes = remote.iter().map(|row| rows[row.index].len()).sum();
    let units = delivery_units(&remote).map_err(RuntimeTransportError::Outbox)?;
    let mut remote = remote.into_iter().map(Some).collect::<Vec<_>>();
    let mut held = Vec::new();
    let mut held_targets = std::collections::BTreeSet::new();
    let mut held_bytes = 0;
    let mut drafts = Vec::<EnvelopeDraft>::new();
    for unit in units {
        let members = unit.rows.iter().filter_map(|row| remote[*row].take());
        let members = members.collect::<Vec<_>>();
        if unit.held {
            for row in members {
                let size = rows[row.index].len();
                // A single half is not dispatchable. Capacity for at least
                // two rows must exist before the first one becomes durable.
                if max_rows < 2 || size >= max_plaintext_bytes {
                    return Err(RuntimeTransportError::Outbox(format!(
                        "held-pair-size:{max_rows}:{size}:{max_plaintext_bytes}"
                    )));
                }
                held.push(row.index);
                held_targets.insert(row.target);
                held_bytes += rows[row.index].len();
            }
            continue;
        }
        let size = members.iter().map(|row| rows[row.index].len()).sum();
        if unit.pair.is_some() && (max_rows < 2 || size > max_plaintext_bytes) {
            return Err(RuntimeTransportError::Outbox(format!(
                "atomic-pair-size:{max_rows}:{size}:{max_plaintext_bytes}"
            )));
        }
        // Only neighbours of one Runtime frame share an envelope: rows of an Account never overtake each other.
        let open = drafts.last_mut().filter(|draft| {
            unit.pair.is_none()
                && draft.pair.is_none()
                && draft.target == members[0].target
                && draft.frame == members[0].frame
                && draft.inputs.len() < max_rows
                && draft.bytes.saturating_add(size) <= max_plaintext_bytes
        });
        if let Some(draft) = open {
            draft.bytes += size;
            draft.positions.extend(members.iter().map(|row| row.index));
            draft
                .inputs
                .extend(members.into_iter().map(|row| row.value));
        } else {
            drafts.push(EnvelopeDraft {
                target: members[0].target.clone(),
                frame: members[0].frame,
                pair: unit.pair,
                bytes: size,
                positions: members.iter().map(|row| row.index).collect(),
                inputs: members.into_iter().map(|row| row.value).collect(),
            });
        }
    }
    Ok(PreparedEnvelopeBatch {
        envelopes: drafts
            .into_iter()
            .map(|draft| build_envelope(&source, draft, rows))
            .collect::<Result<_, _>>()?,
        held,
        held_bytes,
        held_targets,
        row_count,
        bytes,
    })
}

struct EnvelopeDraft {
    target: String,
    frame: (u64, u64),
    pair: Option<AtomicPair>,
    bytes: usize,
    positions: Vec<usize>,
    inputs: Vec<Value>,
}

/// `None` for a row to an Entity of this Runtime.
fn remote_row(
    source: &str,
    local_entity_signers: &BTreeMap<String, String>,
    index: usize,
    value: Value,
) -> Result<Option<RemoteRow>, RuntimeTransportError> {
    let invalid = |what: &str| RuntimeTransportError::Outbox(format!("row={index}:{what}"));
    let Value::Object(mut object) = value else {
        return Err(invalid("object"));
    };
    validate_output(&object, index)?;
    let pair = decode_atomic_pair(&object, index)?;
    let entity_id = normalize_entity_id(required_text(&object, "entityId", index)?)?;
    let signer_id = required_text(&object, "signerId", index)?.to_ascii_lowercase();
    let Some(target) = object.get("runtimeId") else {
        if pair.is_some() {
            return Err(invalid("atomic-pair-local"));
        }
        if local_entity_signers.get(&entity_id) != Some(&signer_id) {
            return Err(invalid("local-route"));
        }
        return Ok(None);
    };
    let target = normalize_runtime_id(target.as_str().ok_or_else(|| invalid("runtimeId"))?)?;
    if target == source {
        return Err(invalid("self-route"));
    }
    let frame = required_object(&object, "sourceRuntimeFrame", index)?;
    let frame = (
        safe_u64(frame.get("height"), "height", index)?,
        safe_u64(frame.get("timestamp"), "timestamp", index)?,
    );
    object.remove("sourceRuntimeFrame");
    object.remove("atomicCrossJurisdictionPair");
    Ok(Some(RemoteRow {
        index,
        target,
        frame,
        pair,
        value: Value::Object(object),
    }))
}

fn build_envelope(
    source: &str,
    draft: EnvelopeDraft,
    rows: &[Vec<u8>],
) -> Result<OutboundEnvelope, RuntimeTransportError> {
    let entity_inputs = draft.inputs;
    let (height, timestamp) = draft.frame;
    let row_count = entity_inputs.len();
    let entity_id = (row_count == 1)
        .then(|| {
            entity_inputs[0]
                .get("entityId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .flatten();
    let transaction_count = entity_inputs.iter().try_fold(0_u64, |count, input| {
        let rows = input
            .get("entityTxs")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        count
            .checked_add(rows as u64)
            .ok_or_else(|| RuntimeTransportError::Outbox("tx-count-overflow".into()))
    })?;
    let mut envelope = Map::from_iter([
        ("sourceRuntimeId".into(), Value::String(source.to_owned())),
        ("sourceRuntimeHeight".into(), Value::from(height)),
        ("sourceRuntimeTimestamp".into(), Value::from(timestamp)),
        ("entityInputs".into(), Value::Array(entity_inputs)),
    ]);
    if let Some(pair) = draft.pair {
        envelope.insert(
            "atomicCrossJurisdictionPair".into(),
            Value::Object(Map::from_iter([
                ("phase".into(), Value::String(pair.phase)),
                ("pairKey".into(), Value::String(pair.pair_key)),
            ])),
        );
    }
    let value = Value::Object(envelope);
    Ok(OutboundEnvelope {
        target_runtime_id: draft.target,
        source_height: height,
        source_timestamp: timestamp,
        entity_id,
        transaction_count,
        value,
        row_count,
        durable_digest: crate::storage::native::ordered_output_digest(
            draft.positions.iter().map(|index| rows[*index].as_slice()),
        )?,
        row_positions: draft.positions,
        durable_bytes: draft.bytes,
    })
}

fn decode_atomic_pair(
    object: &Map<String, Value>,
    index: usize,
) -> Result<Option<AtomicPair>, RuntimeTransportError> {
    let Some(value) = object.get("atomicCrossJurisdictionPair") else {
        return Ok(None);
    };
    let pair = value
        .as_object()
        .ok_or_else(|| RuntimeTransportError::Outbox(format!("row={index}:atomic-pair")))?;
    if pair.len() != 2
        || pair
            .keys()
            .any(|key| !matches!(key.as_str(), "phase" | "pairKey"))
    {
        return Err(RuntimeTransportError::Outbox(format!(
            "row={index}:atomic-pair-fields"
        )));
    }
    let phase = pair
        .get("phase")
        .and_then(Value::as_str)
        .filter(|phase| matches!(*phase, "proposal" | "ack"))
        .ok_or_else(|| RuntimeTransportError::Outbox(format!("row={index}:atomic-pair-phase")))?;
    let pair_key = pair
        .get("pairKey")
        .and_then(Value::as_str)
        .filter(|pair_key| !pair_key.is_empty())
        .ok_or_else(|| RuntimeTransportError::Outbox(format!("row={index}:atomic-pair-key")))?;
    Ok(Some(AtomicPair {
        phase: phase.to_owned(),
        pair_key: pair_key.to_owned(),
    }))
}

fn validate_output(object: &Map<String, Value>, index: usize) -> Result<(), RuntimeTransportError> {
    required_text(object, "entityId", index)?;
    required_text(object, "signerId", index)?;
    let has_payload = [
        "entityTxs",
        "proposedFrame",
        "hashPrecommits",
        "jPrefixAttestations",
        "leaderTimeoutVote",
    ]
    .iter()
    .any(|field| object.contains_key(*field));
    if !has_payload {
        return Err(RuntimeTransportError::Outbox(format!("row={index}:empty")));
    }
    Ok(())
}

fn required_text<'a>(
    object: &'a Map<String, Value>,
    field: &str,
    index: usize,
) -> Result<&'a str, RuntimeTransportError> {
    object
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RuntimeTransportError::Outbox(format!("row={index}:{field}")))
}

fn required_object<'a>(
    object: &'a Map<String, Value>,
    field: &str,
    index: usize,
) -> Result<&'a Map<String, Value>, RuntimeTransportError> {
    object
        .get(field)
        .and_then(Value::as_object)
        .ok_or_else(|| RuntimeTransportError::Outbox(format!("row={index}:{field}")))
}

fn safe_u64(
    value: Option<&Value>,
    field: &str,
    index: usize,
) -> Result<u64, RuntimeTransportError> {
    value
        .and_then(Value::as_u64)
        .filter(|value| *value <= 9_007_199_254_740_991)
        .ok_or_else(|| RuntimeTransportError::Outbox(format!("row={index}:{field}")))
}

pub(super) fn normalize_runtime_id(value: &str) -> Result<String, RuntimeTransportError> {
    let normalized = value.trim().to_ascii_lowercase();
    let body = normalized.strip_prefix("0x").unwrap_or("");
    if body.len() != RUNTIME_ID_BYTES * 2 || !body.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(RuntimeTransportError::Route(format!("runtime-id:{value}")));
    }
    Ok(normalized)
}

pub(super) fn normalize_entity_id(value: &str) -> Result<String, RuntimeTransportError> {
    let normalized = value.trim().to_ascii_lowercase();
    let body = normalized.strip_prefix("0x").unwrap_or("");
    if body.len() != ENTITY_ID_BYTES * 2 || !body.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(RuntimeTransportError::Route(format!("entity-id:{value}")));
    }
    Ok(normalized)
}
