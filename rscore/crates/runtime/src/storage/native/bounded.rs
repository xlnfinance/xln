//! Canonical TypeScript-compatible physical layout for large path values.

use rusty_leveldb::DB;
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use xln_rscore_protocol::hex_util::encode_hex_prefixed;
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use super::NativeStorageError;

pub(crate) const MAX_PHYSICAL_VALUE_BYTES: usize = 10_000;
pub(crate) const CHUNK_PAYLOAD_BYTES: usize = 9_000;
const KEY_BOUNDED_VALUE_CHUNK: u8 = 0x11;
/// A manifest is five short scalars (~120 bytes). A larger owner row is the
/// payload itself, so it is never decoded a second time just to learn that.
const MAX_MANIFEST_BYTES: usize = 4_096;
type PhysicalRow = (Vec<u8>, Vec<u8>);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Manifest {
    pub(crate) byte_length: usize,
    pub(crate) chunk_count: usize,
    pub(crate) digest: String,
}

pub(super) fn uses_generic_bounded_layout(key: &[u8]) -> bool {
    // 0x14 Entity-context rows: a peer sizes Profile and HTLC-envelope
    // leaves and the manifest's page lists grow with the frame. 0x16
    // Runtime-machine leaves: one atom (a pending J batch's encodedBatch or
    // rawTransaction) grows with peer-driven batch width. 0x18/0x19 Rust
    // Account rows. Every such row under 10 KB stays its exact bytes.
    matches!(key.first(), Some(0x14 | 0x16 | 0x18 | 0x19))
}

pub(super) fn is_dedicated_field_chunk(key: &[u8]) -> bool {
    matches!(
        (key.first(), key.len()),
        (Some(0x24), 70) | (Some(0x36), 38)
    ) && super::valid_path_key(key)
}

pub(crate) fn owner_manifest(
    key: &[u8],
    value: &[u8],
) -> Result<Option<Manifest>, NativeStorageError> {
    // Indexed Account and Entity fields contain raw slices of one MessagePack value.
    if is_dedicated_field_chunk(key) {
        return Ok(None);
    }
    decode_manifest(value)
}

pub(crate) fn physical_rows(
    owner_key: &[u8],
    encoded: &[u8],
) -> Result<Vec<PhysicalRow>, NativeStorageError> {
    if !uses_generic_bounded_layout(owner_key) || encoded.len() < MAX_PHYSICAL_VALUE_BYTES {
        return Ok(vec![(owner_key.to_vec(), encoded.to_vec())]);
    }
    let chunk_count = encoded.len().div_ceil(CHUNK_PAYLOAD_BYTES);
    let digest = encode_hex_prefixed(&Sha256::digest(encoded));
    let manifest = CanonicalValue::Object(vec![
        (
            "byteLength".into(),
            CanonicalValue::Number(number(encoded.len(), "byteLength")?),
        ),
        (
            "chunkCount".into(),
            CanonicalValue::Number(number(chunk_count, "chunkCount")?),
        ),
        ("digest".into(), CanonicalValue::String(digest)),
        ("kind".into(), CanonicalValue::String("boundedValue".into())),
        (
            "version".into(),
            CanonicalValue::Number(number(1, "version")?),
        ),
    ]);
    let owner_value = crate::encode_storage_payload(&manifest)?;
    if owner_value.len() >= MAX_PHYSICAL_VALUE_BYTES {
        return Err(NativeStorageError::BoundedValue("MANIFEST_BYTES".into()));
    }
    let mut rows = Vec::with_capacity(chunk_count + 1);
    rows.push((owner_key.to_vec(), owner_value));
    for (index, chunk) in encoded.chunks(CHUNK_PAYLOAD_BYTES).enumerate() {
        rows.push((chunk_key(owner_key, index)?, chunk.to_vec()));
    }
    Ok(rows)
}

pub(super) fn previous_physical_keys(
    database: &mut DB,
    owner_key: &[u8],
) -> Result<Vec<Vec<u8>>, NativeStorageError> {
    let Some(owner_value) = database.get(owner_key).map(|value| value.to_vec()) else {
        return Ok(Vec::new());
    };
    let mut keys = Vec::new();
    if let Some(manifest) = owner_manifest(owner_key, &owner_value)? {
        for index in 0..manifest.chunk_count {
            let key = chunk_key(owner_key, index)?;
            if database.get(&key).is_none() {
                return Err(NativeStorageError::BoundedValue(format!(
                    "CHUNK_MISSING:{index}",
                )));
            }
            keys.push(key);
        }
    }
    keys.push(owner_key.to_vec());
    Ok(keys)
}

/// Derive the exact physical keys from the already-verified logical value in
/// the resident checkpoint cache. The hot checkpoint path must not re-read
/// every owner row (and every chunk) from LevelDB before overwriting it.
pub(crate) fn physical_keys_for_value(
    owner_key: &[u8],
    encoded: &[u8],
) -> Result<Vec<Vec<u8>>, NativeStorageError> {
    physical_keys_for_length(owner_key, encoded.len())
}

/// Same derivation from the logical byte length alone, for RAM mirrors that
/// keep only the length of each durable value.
pub(super) fn physical_keys_for_length(
    owner_key: &[u8],
    logical_length: usize,
) -> Result<Vec<Vec<u8>>, NativeStorageError> {
    let mut keys = Vec::new();
    if uses_generic_bounded_layout(owner_key) && logical_length >= MAX_PHYSICAL_VALUE_BYTES {
        for index in 0..logical_length.div_ceil(CHUNK_PAYLOAD_BYTES) {
            keys.push(chunk_key(owner_key, index)?);
        }
    }
    keys.push(owner_key.to_vec());
    Ok(keys)
}

/// Logical byte length of one stored owner row without reading its chunks.
pub(crate) fn logical_length(owner_value: &[u8]) -> Result<usize, NativeStorageError> {
    Ok(decode_manifest(owner_value)?.map_or(owner_value.len(), |manifest| manifest.byte_length))
}

/// Read one bounded value of a namespace this store writes.
pub(super) fn collapse(
    database: &mut DB,
    owner_key: &[u8],
    owner_value: &[u8],
) -> Result<Vec<u8>, NativeStorageError> {
    match owner_manifest(owner_key, owner_value)? {
        None => Ok(owner_value.to_vec()),
        Some(manifest) if uses_generic_bounded_layout(owner_key) => {
            read_chunks(database, owner_key, &manifest)
        }
        Some(_) => Err(NativeStorageError::BoundedValue("OWNER_NAMESPACE".into())),
    }
}

/// Read one bounded value of any TypeScript namespace, for the canonical WAL reader.
pub(crate) fn collapse_owner(
    database: &mut DB,
    owner_key: &[u8],
    owner_value: Vec<u8>,
) -> Result<Vec<u8>, NativeStorageError> {
    match owner_manifest(owner_key, &owner_value)? {
        None => Ok(owner_value),
        Some(manifest) => read_chunks(database, owner_key, &manifest),
    }
}

fn read_chunks(
    database: &mut DB,
    owner_key: &[u8],
    manifest: &Manifest,
) -> Result<Vec<u8>, NativeStorageError> {
    let mut bytes = Vec::with_capacity(manifest.byte_length);
    for index in 0..manifest.chunk_count {
        let key = chunk_key(owner_key, index)?;
        let chunk = database
            .get(&key)
            .map(|value| value.to_vec())
            .ok_or_else(|| NativeStorageError::BoundedValue(format!("CHUNK_MISSING:{index}")))?;
        let expected = (manifest.byte_length - bytes.len()).min(CHUNK_PAYLOAD_BYTES);
        if chunk.len() != expected {
            return Err(NativeStorageError::BoundedValue(format!(
                "CHUNK_BYTES:{index}:{}:{expected}",
                chunk.len(),
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.len() != manifest.byte_length {
        return Err(NativeStorageError::BoundedValue("BYTE_LENGTH".into()));
    }
    let actual = encode_hex_prefixed(&Sha256::digest(&bytes));
    if actual != manifest.digest {
        return Err(NativeStorageError::BoundedValue("DIGEST".into()));
    }
    Ok(bytes)
}

fn decode_manifest(encoded: &[u8]) -> Result<Option<Manifest>, NativeStorageError> {
    if encoded.len() > MAX_MANIFEST_BYTES {
        return Ok(None);
    }
    let value = crate::decode_storage_payload(encoded)?;
    let Some(object) = value.as_object() else {
        return Ok(None);
    };
    if object.get("kind").and_then(Value::as_str) != Some("boundedValue") {
        return Ok(None);
    }
    if object.len() != 5
        || !["kind", "version", "byteLength", "chunkCount", "digest"]
            .iter()
            .all(|field| object.contains_key(*field))
        || object.get("version").and_then(Value::as_u64) != Some(1)
    {
        return Err(NativeStorageError::BoundedValue("MANIFEST_FIELDS".into()));
    }
    let byte_length = object
        .get("byteLength")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .filter(|value| *value >= MAX_PHYSICAL_VALUE_BYTES)
        .ok_or_else(|| NativeStorageError::BoundedValue("BYTE_LENGTH".into()))?;
    let chunk_count = object
        .get("chunkCount")
        .and_then(Value::as_u64)
        // A chunk key holds a u32 index, and the reader reserves the whole length up front.
        .filter(|value| u32::try_from(*value).is_ok())
        .and_then(|value| usize::try_from(value).ok())
        .filter(|value| *value == byte_length.div_ceil(CHUNK_PAYLOAD_BYTES))
        .ok_or_else(|| NativeStorageError::BoundedValue("CHUNK_COUNT".into()))?;
    let digest = object
        .get("digest")
        .and_then(Value::as_str)
        .filter(|value| valid_digest(value))
        .ok_or_else(|| NativeStorageError::BoundedValue("DIGEST_FORMAT".into()))?
        .to_ascii_lowercase();
    Ok(Some(Manifest {
        byte_length,
        chunk_count,
        digest,
    }))
}

pub(crate) fn chunk_key(owner_key: &[u8], index: usize) -> Result<Vec<u8>, NativeStorageError> {
    let owner_length = u16::try_from(owner_key.len())
        .map_err(|_| NativeStorageError::BoundedValue("OWNER_KEY_LENGTH".into()))?;
    let index =
        u32::try_from(index).map_err(|_| NativeStorageError::BoundedValue("CHUNK_INDEX".into()))?;
    let mut key = Vec::with_capacity(3 + owner_key.len() + 4);
    key.push(KEY_BOUNDED_VALUE_CHUNK);
    key.extend_from_slice(&owner_length.to_be_bytes());
    key.extend_from_slice(owner_key);
    key.extend_from_slice(&index.to_be_bytes());
    Ok(key)
}

fn number(value: usize, field: &'static str) -> Result<CanonicalNumber, NativeStorageError> {
    let value = u64::try_from(value)
        .map_err(|_| NativeStorageError::BoundedValue(format!("{field}:RANGE")))?;
    CanonicalNumber::try_from_u64(value)
        .map_err(|_| NativeStorageError::BoundedValue(format!("{field}:SAFE_INTEGER")))
}

fn valid_digest(value: &str) -> bool {
    value.len() == 66
        && value.starts_with("0x")
        && value.as_bytes()[2..]
            .iter()
            .all(|byte| byte.is_ascii_hexdigit())
}
