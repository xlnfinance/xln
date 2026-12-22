//! Exact inverse of `core/storage/schema/entity/graph-codec.ts`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};
use sha2::{Digest as _, Sha256};
use thiserror::Error;
use xln_rscore_protocol::hex_util::encode_hex_prefixed as hex;
use xln_rscore_protocol::{PersistentRadixMap, encode_canonical_consensus_bytes};

use crate::radix_branch::verify_radix_branches;
use crate::{
    EntityTreeProjectionDescriptor, StorageMessagePackError, TaggedJsonError,
    canonical_value_from_tagged_json, decode_storage_payload,
};

#[derive(Debug, Error)]
pub enum EntityTreeRestoreError {
    #[error("RRS_RESTORE_ENTITY_TREE:{0}")]
    Invalid(String),
    #[error(transparent)]
    Storage(#[from] StorageMessagePackError),
    #[error(transparent)]
    Tagged(#[from] TaggedJsonError),
    #[error("RRS_RESTORE_ENTITY_TREE_RADIX:{0}")]
    Radix(String),
}

fn invalid(detail: impl Into<String>) -> EntityTreeRestoreError {
    EntityTreeRestoreError::Invalid(detail.into())
}

fn exact_leaf(
    value: Value,
    namespace_tag: u8,
    key_bytes: &[u8],
) -> Result<(String, Value), EntityTreeRestoreError> {
    let leaf = value.as_object().ok_or_else(|| invalid("LEAF_OBJECT"))?;
    let mut fields = leaf.keys().map(String::as_str).collect::<Vec<_>>();
    fields.sort_unstable();
    if fields != ["key", "value"] {
        return Err(invalid(format!("LEAF_FIELDS:{}", fields.join(","))));
    }
    let key = leaf
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("LEAF_KEY"))?
        .to_owned();
    let encoded = EntityTreeProjectionDescriptor::leaf_key(namespace_tag, &key)
        .map_err(EntityTreeRestoreError::Radix)?;
    if encoded != key_bytes {
        return Err(invalid(format!("LEAF_KEY_BYTES:{key}")));
    }
    let value = leaf
        .get("value")
        .cloned()
        .ok_or_else(|| invalid("LEAF_VALUE"))?;
    Ok((key, value))
}

fn prefix(tag: u8, owner: &[u8; 32], namespace_tag: u8) -> Vec<u8> {
    let mut output = Vec::with_capacity(34);
    output.push(tag);
    output.extend_from_slice(owner);
    output.push(namespace_tag);
    output
}

pub struct HydratedEntityTree {
    pub tagged_map: Value,
    pub used_keys: BTreeSet<Vec<u8>>,
}

/// Rebuild a persisted Entity collection from its leaf values, authenticate
/// its canonical root, then require every stored branch to equal the rebuilt
/// Patricia record. Neither corrupt edges nor unreachable extra rows survive.
pub fn hydrate_entity_tree(
    rows: &BTreeMap<Vec<u8>, Vec<u8>>,
    owner: &[u8; 32],
    namespace_tag: u8,
    expected_root: &[u8; 32],
    expected_count: usize,
) -> Result<HydratedEntityTree, EntityTreeRestoreError> {
    let leaf_prefix = prefix(0x38, owner, namespace_tag);
    let mut leaves = Vec::<(Vec<u8>, String, Value)>::new();
    let mut used_keys = BTreeSet::new();
    for (storage_key, bytes) in rows
        .range(leaf_prefix.clone()..)
        .take_while(|(key, _)| key.starts_with(&leaf_prefix))
    {
        let key_bytes = storage_key
            .get(leaf_prefix.len()..)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| invalid("LEAF_STORAGE_KEY"))?;
        let (key, value) = exact_leaf(decode_storage_payload(bytes)?, namespace_tag, key_bytes)?;
        leaves.push((key_bytes.to_vec(), key, value));
        used_keys.insert(storage_key.clone());
    }
    leaves.sort_by(|left, right| left.0.cmp(&right.0));
    let mut tree = PersistentRadixMap::empty();
    for (key_bytes, _, value) in &leaves {
        let canonical = canonical_value_from_tagged_json(value)?;
        let encoded = encode_canonical_consensus_bytes(&canonical)
            .map_err(|error| EntityTreeRestoreError::Radix(error.to_string()))?;
        tree = tree
            .updated(key_bytes.clone(), canonical, Sha256::digest(encoded).into())
            .map_err(|error| EntityTreeRestoreError::Radix(error.to_string()))?;
    }
    if tree.len() != expected_count || tree.root_hash() != *expected_root {
        return Err(invalid(format!(
            "ROOT:expected={}:actual={}:expectedCount={expected_count}:actualCount={}",
            hex(expected_root),
            hex(&tree.root_hash()),
            tree.len(),
        )));
    }
    let branch_prefix = prefix(0x37, owner, namespace_tag);
    verify_radix_branches(rows, &branch_prefix, &tree, &mut used_keys).map_err(invalid)?;
    Ok(HydratedEntityTree {
        tagged_map: Value::Object(Map::from_iter([
            ("__xlnType".into(), Value::String("Map".into())),
            (
                "value".into(),
                Value::Array(
                    leaves
                        .into_iter()
                        .map(|(_, key, value)| Value::Array(vec![Value::String(key), value]))
                        .collect(),
                ),
            ),
        ])),
        used_keys,
    })
}
