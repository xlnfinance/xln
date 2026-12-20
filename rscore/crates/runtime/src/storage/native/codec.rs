//! Canonical frame/head/checkpoint codecs and ordered outbox commitment.

use std::collections::BTreeMap;

use serde_json::Value;
use sha2::{Digest as _, Sha256};
use xln_rscore_protocol::{CanonicalNumber, CanonicalValue};

use super::NativeStorageError;
use super::types::StorageHead;

const OUTBOX_DIGEST_DOMAIN: &[u8] = b"xln.runtime.outbox.v1";
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub(super) fn output_digest(rows: &[Vec<u8>]) -> Result<[u8; 32], NativeStorageError> {
    ordered_output_digest(rows.iter().map(Vec::as_slice))
}

pub(crate) fn ordered_output_digest<'a>(
    rows: impl ExactSizeIterator<Item = &'a [u8]>,
) -> Result<[u8; 32], NativeStorageError> {
    let count =
        u32::try_from(rows.len()).map_err(|_| NativeStorageError::OutputCount(rows.len()))?;
    let mut digest = Sha256::new();
    digest.update(OUTBOX_DIGEST_DOMAIN);
    digest.update(count.to_be_bytes());
    for row in rows {
        let length =
            u32::try_from(row.len()).map_err(|_| NativeStorageError::OutputBytes(row.len()))?;
        digest.update(length.to_be_bytes());
        digest.update(row);
    }
    Ok(digest.finalize().into())
}

pub(super) fn validate_storage_row(bytes: &[u8]) -> Result<(), NativeStorageError> {
    crate::decode_storage_payload(bytes)?;
    Ok(())
}

pub(super) fn validate_checkpoint_rows(
    changes: &[super::PathNodeChange],
) -> Result<(), NativeStorageError> {
    let mut rows = BTreeMap::new();
    let mut chunks = BTreeMap::new();
    for change in changes {
        let key = change.key.as_bytes();
        let value = change.value.as_deref();
        if rows.insert(key, value).is_some() {
            return Err(NativeStorageError::DuplicateNodeKey(key.to_vec()));
        }
        if let Some(bytes) = value {
            if key[0] == 0x36 && super::bounded::is_dedicated_field_chunk(key) {
                *chunks.entry(&key[..34]).or_default() += 1;
            } else {
                validate_storage_row(bytes)?;
            }
        }
    }
    for (field, count) in chunks {
        crate::restore::validate_entity_chunks(&rows, field, count)
            .map_err(|error| NativeStorageError::BoundedValue(error.to_string()))?;
    }
    Ok(())
}

pub(super) fn encode_head(head: &StorageHead) -> Result<Vec<u8>, NativeStorageError> {
    let fields = vec![
        field("schemaVersion", head.schema_version)?,
        field("latestHeight", head.latest_height)?,
        field("latestMaterializedHeight", head.latest_materialized_height)?,
        field("latestSnapshotHeight", head.latest_snapshot_height)?,
        field("snapshotPeriodFrames", head.snapshot_period_frames)?,
        field("retainSnapshots", head.retain_snapshots)?,
        field("epochMaxBytes", head.epoch_max_bytes)?,
        field("accountMerkleRadix", head.account_merkle_radix)?,
        field("epochReplayBytes", head.epoch_replay_bytes)?,
        field("retainedWalBytes", head.retained_wal_bytes)?,
    ];
    crate::encode_storage_payload(&CanonicalValue::Object(fields)).map_err(Into::into)
}

pub(super) fn decode_head(bytes: &[u8]) -> Result<StorageHead, NativeStorageError> {
    let value = crate::decode_storage_payload(bytes)?;
    let object = value
        .as_object()
        .ok_or(NativeStorageError::Head("object"))?;
    let head = StorageHead {
        schema_version: unsigned(object.get("schemaVersion"), "schemaVersion")?,
        latest_height: unsigned(object.get("latestHeight"), "latestHeight")?,
        latest_materialized_height: unsigned(
            object.get("latestMaterializedHeight"),
            "latestMaterializedHeight",
        )?,
        latest_snapshot_height: unsigned(
            object.get("latestSnapshotHeight"),
            "latestSnapshotHeight",
        )?,
        snapshot_period_frames: unsigned(
            object.get("snapshotPeriodFrames"),
            "snapshotPeriodFrames",
        )?,
        retain_snapshots: unsigned(object.get("retainSnapshots"), "retainSnapshots")?,
        epoch_max_bytes: unsigned(object.get("epochMaxBytes"), "epochMaxBytes")?,
        account_merkle_radix: unsigned(object.get("accountMerkleRadix"), "accountMerkleRadix")?,
        epoch_replay_bytes: unsigned(object.get("epochReplayBytes"), "epochReplayBytes")?,
        retained_wal_bytes: unsigned(object.get("retainedWalBytes"), "retainedWalBytes")?,
    };
    validate_head(&head)?;
    Ok(head)
}

pub(super) fn encode_checkpoint(
    height: u64,
    state_root: &[u8; 32],
) -> Result<Vec<u8>, NativeStorageError> {
    let fields = vec![
        ("height".to_string(), number(height)?),
        (
            "stateRoot".to_string(),
            CanonicalValue::String(format_hash(state_root)),
        ),
    ];
    crate::encode_storage_payload(&CanonicalValue::Object(fields)).map_err(Into::into)
}

pub(super) fn decode_checkpoint(bytes: &[u8]) -> Result<(u64, [u8; 32]), NativeStorageError> {
    let value = crate::decode_storage_payload(bytes)?;
    let object = value
        .as_object()
        .ok_or(NativeStorageError::Checkpoint("object"))?;
    Ok((
        unsigned(object.get("height"), "checkpoint.height")?,
        parse_hash(object.get("stateRoot"), "checkpoint.stateRoot")?,
    ))
}

fn validate_head(head: &StorageHead) -> Result<(), NativeStorageError> {
    if head.schema_version != crate::storage::STORAGE_SCHEMA_VERSION {
        return Err(NativeStorageError::Head("schemaVersion"));
    }
    if head.latest_materialized_height > head.latest_height
        || head.latest_snapshot_height > head.latest_height
    {
        return Err(NativeStorageError::Head("height-order"));
    }
    if head.snapshot_period_frames == 0
        || head.retain_snapshots == 0
        || head.epoch_max_bytes == 0
        || head.account_merkle_radix != 16
    {
        return Err(NativeStorageError::Head("config"));
    }
    Ok(())
}

fn unsigned(value: Option<&Value>, field: &'static str) -> Result<u64, NativeStorageError> {
    value
        .and_then(Value::as_u64)
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or(NativeStorageError::FrameField(field))
}

fn number(value: u64) -> Result<CanonicalValue, NativeStorageError> {
    CanonicalNumber::try_from_u64(value)
        .map(CanonicalValue::Number)
        .map_err(|_| NativeStorageError::UnsafeNumber(value))
}

fn field(name: &str, value: u64) -> Result<(String, CanonicalValue), NativeStorageError> {
    Ok((name.to_string(), number(value)?))
}

fn parse_hash(value: Option<&Value>, field: &'static str) -> Result<[u8; 32], NativeStorageError> {
    let text = value
        .and_then(Value::as_str)
        .and_then(|value| value.strip_prefix("0x"))
        .filter(|value| value.len() == 64)
        .ok_or(NativeStorageError::FrameField(field))?;
    let mut output = [0_u8; 32];
    for (index, byte) in output.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[index * 2..index * 2 + 2], 16)
            .map_err(|_| NativeStorageError::FrameField(field))?;
    }
    Ok(output)
}

fn format_hash(value: &[u8; 32]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(66);
    output.push_str("0x");
    for byte in value {
        output.push(char::from(DIGITS[usize::from(byte >> 4)]));
        output.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
    output
}

#[cfg(test)]
#[test]
fn entity_checkpoint_chunks_require_one_complete_authenticated_value() {
    use super::{PathNodeChange, PathNodeKey};
    let row = |key, value| PathNodeChange {
        key: PathNodeKey::new(key).unwrap(),
        value: Some(value),
    };
    let owner = [0x42; 32];
    let field = [vec![0x36], owner.to_vec(), vec![1]].concat();
    let bytes = crate::encode_storage_payload(&CanonicalValue::String("a".repeat(10_010))).unwrap();
    let manifest = serde_json::json!({
        "schemaVersion": crate::storage::STORAGE_SCHEMA_VERSION,
        "trees": [],
        "fields": [{
            "tag": 1, "chunkCount": 2, "byteLength": bytes.len(),
            "valueHash": format!("0x{:x}", Sha256::digest(&bytes)),
        }],
    });
    let canonical = crate::canonical_value_from_tagged_json(&manifest).unwrap();
    let mut rows = vec![row(
        [vec![0x21], owner.to_vec()].concat(),
        crate::encode_storage_payload(&canonical).unwrap(),
    )];
    let chunk = |index: u32, bytes: &[u8]| {
        row(
            [field.as_slice(), &index.to_be_bytes()].concat(),
            bytes.to_vec(),
        )
    };
    rows.push(chunk(0, &bytes[..9_999]));
    assert!(validate_checkpoint_rows(&rows).is_err());
    rows.push(chunk(1, &bytes[9_999..]));
    validate_checkpoint_rows(&rows).unwrap();
    rows.push(chunk(2, &[1]));
    assert!(validate_checkpoint_rows(&rows).is_err());
    rows.pop();
    rows[2].value.as_mut().unwrap()[0] ^= 1;
    assert!(validate_checkpoint_rows(&rows).is_err());
    rows[1] = chunk(0, &bytes[..9_998]);
    rows[2] = chunk(1, &bytes[9_998..]);
    assert!(validate_checkpoint_rows(&rows).is_err());
}
