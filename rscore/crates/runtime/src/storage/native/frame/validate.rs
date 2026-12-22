use std::collections::{BTreeMap, BTreeSet};

#[cfg(test)]
use std::cell::Cell;

use serde_json::{Map, Value};
use sha2::{Digest as _, Sha256};
use xln_rscore_protocol::hex_util::{decode_canonical_hex_array, encode_hex_prefixed};

use crate::decode_storage_payload;

use super::types::{
    Digest, RuntimeFrameCodecError, RuntimeMachineGraphRoot, ValidatedRuntimeFrame,
};
use super::value::{encode, encode_frame_record};
use super::{FRAME_DOMAIN, MAX_SAFE_INTEGER};

#[cfg(test)]
thread_local! {
    static RUNTIME_FRAME_VALIDATION_COUNT: Cell<usize> = const { Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn reset_runtime_frame_validation_count() {
    RUNTIME_FRAME_VALIDATION_COUNT.set(0);
}

#[cfg(test)]
pub(crate) fn runtime_frame_validation_count() -> usize {
    RUNTIME_FRAME_VALIDATION_COUNT.get()
}

const REQUIRED_FIELDS: [&str; 13] = [
    "height",
    "timestamp",
    "prevFrameHash",
    "frameHash",
    "replicaMetaDigest",
    "postStateHash",
    "materializedState",
    "runtimeInput",
    "runtimeOutputCount",
    "runtimeOutputsDigest",
    "touchedEntities",
    "touchedAccounts",
    "touchedBookEntities",
];

const OPTIONAL_FIELDS: [&str; 5] = [
    "canonicalStateHash",
    "canonicalEntityHashes",
    "runtimeMachineRoot",
    "accountAuthorityCheckpoints",
    "entityContextRefs",
];

fn object<'a>(
    value: &'a Value,
    field: &'static str,
) -> Result<&'a Map<String, Value>, RuntimeFrameCodecError> {
    value
        .as_object()
        .ok_or(RuntimeFrameCodecError::Field(field))
}

fn field<'a>(
    object: &'a Map<String, Value>,
    name: &'static str,
) -> Result<&'a Value, RuntimeFrameCodecError> {
    object.get(name).ok_or(RuntimeFrameCodecError::Field(name))
}

fn unsigned(
    object: &Map<String, Value>,
    name: &'static str,
) -> Result<u64, RuntimeFrameCodecError> {
    field(object, name)?
        .as_u64()
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or(RuntimeFrameCodecError::Field(name))
}

/// The frame hash covers the written text, so a digest has one spelling (TS requireStorageHash).
fn digest(value: &Value, field: &'static str) -> Result<Digest, RuntimeFrameCodecError> {
    value
        .as_str()
        .and_then(decode_canonical_hex_array::<32>)
        .ok_or(RuntimeFrameCodecError::Field(field))
}

fn digest_field(
    object: &Map<String, Value>,
    name: &'static str,
) -> Result<Digest, RuntimeFrameCodecError> {
    digest(field(object, name)?, name)
}

fn validate_fields(frame: &Map<String, Value>) -> Result<(), RuntimeFrameCodecError> {
    let allowed = REQUIRED_FIELDS
        .iter()
        .chain(OPTIONAL_FIELDS.iter())
        .copied()
        .collect::<BTreeSet<_>>();
    if REQUIRED_FIELDS
        .iter()
        .any(|field| !frame.contains_key(*field))
        || frame.keys().any(|field| !allowed.contains(field.as_str()))
    {
        return Err(RuntimeFrameCodecError::Fields);
    }
    Ok(())
}

fn validate_runtime_input(
    value: &Value,
    field: &'static str,
) -> Result<(), RuntimeFrameCodecError> {
    let input = object(value, field)?;
    let required = ["runtimeTxs", "entityInputs"];
    let allowed = [
        "runtimeTxs",
        "entityInputs",
        "jInputs",
        "timestamp",
        "queuedAt",
        "failedEntityProposals",
    ];
    if required.iter().any(|key| !input.contains_key(*key))
        || input.keys().any(|key| !allowed.contains(&key.as_str()))
        || !input["runtimeTxs"].is_array()
        || !input["entityInputs"].is_array()
    {
        return Err(RuntimeFrameCodecError::RuntimeInputObject(field));
    }
    Ok(())
}

fn validate_canonical_roots(frame: &Map<String, Value>) -> Result<(), RuntimeFrameCodecError> {
    let fields = ["canonicalStateHash", "canonicalEntityHashes"];
    let present = fields.map(|field| frame.contains_key(field));
    if present.iter().any(|value| *value) && present.iter().any(|value| !*value) {
        return Err(RuntimeFrameCodecError::MaterializedRootsRequired);
    }
    if frame.get("materializedState").and_then(Value::as_bool) == Some(true) && !present[0] {
        return Err(RuntimeFrameCodecError::MaterializedRootsRequired);
    }
    let materialized = frame.get("materializedState").and_then(Value::as_bool) == Some(true);
    if materialized && !frame.contains_key("runtimeMachineRoot") {
        return Err(RuntimeFrameCodecError::MachineRootRequired);
    }
    if !materialized && frame.contains_key("runtimeMachineRoot") {
        return Err(RuntimeFrameCodecError::MachineRootMaterializedOnly);
    }
    if let Some(value) = frame.get("canonicalStateHash") {
        digest(value, "canonicalStateHash")?;
    }
    Ok(())
}

fn runtime_machine_root(
    frame: &Map<String, Value>,
) -> Result<Option<RuntimeMachineGraphRoot>, RuntimeFrameCodecError> {
    let Some(value) = frame.get("runtimeMachineRoot") else {
        return Ok(None);
    };
    let value = object(value, "runtimeMachineRoot")?;
    if value.len() != 2 || !value.contains_key("rootHash") || !value.contains_key("leafCount") {
        return Err(RuntimeFrameCodecError::Field("runtimeMachineRoot"));
    }
    Ok(Some(RuntimeMachineGraphRoot {
        root_hash: digest_field(value, "rootHash")?,
        leaf_count: unsigned(value, "leafCount")?,
    }))
}

/// The certified Entity roots one frame names: exact rows, one per Entity.
pub(crate) fn canonical_entity_roots(
    value: &Value,
) -> Result<BTreeMap<Digest, Digest>, RuntimeFrameCodecError> {
    let rows = value
        .as_array()
        .ok_or(RuntimeFrameCodecError::Field("canonicalEntityHashes"))?;
    let mut roots = BTreeMap::new();
    for row in rows {
        let row = object(row, "canonicalEntityHashes")?;
        if row.len() != 3 {
            return Err(RuntimeFrameCodecError::Field("canonicalEntityHashes"));
        }
        unsigned(row, "cellCount")?;
        let entity_id = digest(field(row, "entityId")?, "canonicalEntityHashes.entityId")?;
        let hash = digest(field(row, "hash")?, "canonicalEntityHashes.hash")?;
        if roots.insert(entity_id, hash).is_some() {
            return Err(RuntimeFrameCodecError::DuplicateEntity(
                encode_hex_prefixed(&entity_id),
            ));
        }
    }
    Ok(roots)
}

fn sorted_entity_hashes(frame: &mut Map<String, Value>) -> Result<(), RuntimeFrameCodecError> {
    let Some(value) = frame.get_mut("canonicalEntityHashes") else {
        return Ok(());
    };
    canonical_entity_roots(value)?;
    if let Value::Array(rows) = value {
        rows.sort_by(|left, right| left["entityId"].as_str().cmp(&right["entityId"].as_str()));
    }
    Ok(())
}

fn recompute_frame_hash(frame: &Map<String, Value>) -> Result<Digest, RuntimeFrameCodecError> {
    let mut base = frame.clone();
    base.remove("frameHash");
    sorted_entity_hashes(&mut base)?;
    base.insert("kind".into(), Value::String(FRAME_DOMAIN.into()));
    base.entry("canonicalEntityHashes")
        .or_insert_with(|| Value::Array(vec![]));
    Ok(Sha256::digest(encode(&Value::Object(base))?).into())
}

fn validate_exact_bytes(bytes: &[u8], value: &Value) -> Result<(), RuntimeFrameCodecError> {
    let canonical = encode_frame_record(value)?;
    if canonical != bytes {
        let offset = bytes
            .iter()
            .zip(canonical.iter())
            .position(|(stored, encoded)| stored != encoded)
            .unwrap_or_else(|| bytes.len().min(canonical.len()));
        return Err(RuntimeFrameCodecError::NonCanonicalBytes {
            offset,
            stored: bytes
                .get(offset)
                .map_or_else(|| "eof".into(), |value| format!("0x{value:02x}")),
            canonical: canonical
                .get(offset)
                .map_or_else(|| "eof".into(), |value| format!("0x{value:02x}")),
            stored_len: bytes.len(),
            canonical_len: canonical.len(),
            stored_window: byte_window(bytes, offset),
            canonical_window: byte_window(&canonical, offset),
        });
    }
    Ok(())
}

fn byte_window(bytes: &[u8], offset: usize) -> String {
    let start = offset.saturating_sub(16);
    let end = bytes.len().min(offset.saturating_add(48));
    bytes[start..end]
        .iter()
        .map(|value| format!("{value:02x}"))
        .collect::<String>()
}

pub(crate) fn decode_and_validate_runtime_frame(
    bytes: &[u8],
) -> Result<(Value, ValidatedRuntimeFrame), RuntimeFrameCodecError> {
    #[cfg(test)]
    RUNTIME_FRAME_VALIDATION_COUNT.set(RUNTIME_FRAME_VALIDATION_COUNT.get() + 1);
    let value = decode_storage_payload(bytes)?;
    let frame = object(&value, "object")?;
    validate_fields(frame)?;
    let height = unsigned(frame, "height")?;
    if height == 0 {
        return Err(RuntimeFrameCodecError::Field("height"));
    }
    let timestamp = unsigned(frame, "timestamp")?;
    let prev_frame_hash = digest_field(frame, "prevFrameHash")?;
    let frame_hash = digest_field(frame, "frameHash")?;
    digest_field(frame, "replicaMetaDigest")?;
    digest_field(frame, "postStateHash")?;
    let materialized_state = field(frame, "materializedState")?
        .as_bool()
        .ok_or(RuntimeFrameCodecError::Field("materializedState"))?;
    validate_runtime_input(field(frame, "runtimeInput")?, "runtimeInput")?;
    validate_canonical_roots(frame)?;
    let canonical_state_hash = frame
        .get("canonicalStateHash")
        .map(|value| digest(value, "canonicalStateHash"))
        .transpose()?;
    let runtime_machine_root = runtime_machine_root(frame)?;
    let output_count = usize::try_from(unsigned(frame, "runtimeOutputCount")?)
        .map_err(|_| RuntimeFrameCodecError::Field("runtimeOutputCount"))?;
    if output_count > super::super::MAX_OUTPUT_ROWS {
        return Err(RuntimeFrameCodecError::Field("runtimeOutputCount"));
    }
    let output_digest = digest_field(frame, "runtimeOutputsDigest")?;
    if recompute_frame_hash(frame)? != frame_hash {
        return Err(RuntimeFrameCodecError::FrameHash);
    }
    validate_exact_bytes(bytes, &value)?;
    Ok((
        value,
        ValidatedRuntimeFrame {
            height,
            timestamp,
            prev_frame_hash,
            frame_hash,
            materialized_state,
            output_count,
            output_digest,
            canonical_state_hash,
            runtime_machine_root,
        },
    ))
}

pub fn validate_runtime_frame(
    bytes: &[u8],
) -> Result<ValidatedRuntimeFrame, RuntimeFrameCodecError> {
    decode_and_validate_runtime_frame(bytes).map(|(_, validated)| validated)
}
